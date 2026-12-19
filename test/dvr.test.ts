import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createDvrServer, type DvrServerInstance } from "../src/server.js";
import { RecordingStore, resolveSafeFilePath } from "../src/store.js";

describe("astro-dvr", () => {
  let tmpDir: string;
  let recordingsDir: string;
  let stateDir: string;
  let sampleTsPath: string;
  let streamServer: http.Server;
  let streamUrl: string;
  let dvr: DvrServerInstance;
  let baseUrl: string;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "astro-dvr-test-"));
    recordingsDir = path.join(tmpDir, "recordings");
    stateDir = path.join(tmpDir, "state");
    sampleTsPath = path.join(tmpDir, "sample.ts");

    // Generate a tiny real 3-second MPEG-TS clip with ffmpeg for end-to-end recording & Range tests
    execFileSync("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=3:size=160x90:rate=10",
      "-c:v",
      "mpeg2video",
      "-f",
      "mpegts",
      "-y",
      sampleTsPath,
    ]);

    const sampleBytes = await readFile(sampleTsPath);
    streamServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "video/mp2t" });
      // Drip chunks so recording stays active long enough to test /stop
      let sent = 0;
      const chunk = Math.max(1024, Math.floor(sampleBytes.length / 8));
      const iv = setInterval(() => {
        if (sent >= sampleBytes.length) {
          // Loop stream so stop test is deterministic
          sent = 0;
        }
        const slice = sampleBytes.subarray(sent, Math.min(sampleBytes.length, sent + chunk));
        sent += chunk;
        if (!res.writableEnded) {
          res.write(slice);
        }
      }, 60);
      res.on("close", () => clearInterval(iv));
    });
    await new Promise<void>((resolve) => streamServer.listen(0, "127.0.0.1", () => resolve()));
    const sAddr = streamServer.address();
    const sPort = typeof sAddr === "object" && sAddr ? sAddr.port : 0;
    streamUrl = `http://127.0.0.1:${sPort}/live.ts`;

    dvr = await createDvrServer({
      host: "127.0.0.1",
      port: 0,
      recordingsDir,
      stateDir,
      token: "test-secret-token",
      ffmpegPath: "ffmpeg",
      defaultDurationMinutes: 60,
      maxDurationMinutes: 720,
      schedulerIntervalMs: 250,
    });
    const { port } = await dvr.start();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await dvr?.close();
    await new Promise<void>((resolve) => streamServer?.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  });

  test("path traversal safety rejects unsafe file names", () => {
    expect(resolveSafeFilePath(recordingsDir, "../secret.txt")).toBeNull();
    expect(resolveSafeFilePath(recordingsDir, "sub/file.ts")).toBeNull();
    expect(resolveSafeFilePath(recordingsDir, "a\\b.ts")).toBeNull();
    expect(resolveSafeFilePath(recordingsDir, ".astro-dvr-state.json")).toBeNull();
    expect(resolveSafeFilePath(recordingsDir, "good_file.ts")).toBe(
      path.join(path.resolve(recordingsDir), "good_file.ts")
    );
  });

  test("enforces Bearer token and query token auth", async () => {
    const unauth = await fetch(`${baseUrl}/health`);
    expect(unauth.status).toBe(401);

    const wrong = await fetch(`${baseUrl}/health`, {
      headers: { Authorization: "Bearer wrong" },
    });
    expect(wrong.status).toBe(401);

    const bearer = await fetch(`${baseUrl}/health`, {
      headers: { Authorization: "Bearer test-secret-token" },
    });
    expect(bearer.status).toBe(200);
    const body = (await bearer.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.name).toBe("astro-dvr");
    expect(body.ffmpeg).toBe(true);
    expect(body.storageMounted).toBe(true);
    expect(typeof body.freeBytes).toBe("number");
    expect((body.freeBytes as number) > 0).toBe(true);

    const queryOk = await fetch(`${baseUrl}/health?token=test-secret-token`);
    expect(queryOk.status).toBe(200);
  });

  test("starts, stops, streams with HTTP Range (206), and deletes a recording", async () => {
    const startRes = await fetch(`${baseUrl}/api/recordings/start`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-secret-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        streamUrl,
        title: "Big Game",
        channelName: "Sports HD",
        durationMinutes: 5,
      }),
    });
    expect(startRes.status).toBe(201);
    const startBody = (await startRes.json()) as { recording: { id: string; status: string; fileName: string; streamPath: string } };
    expect(startBody.recording.status).toBe("recording");
    const recId = startBody.recording.id;

    // Wait briefly so ffmpeg writes real TS packets
    await new Promise((r) => setTimeout(r, 900));

    const stopRes = await fetch(`${baseUrl}/api/recordings/${recId}/stop`, {
      method: "POST",
      headers: { Authorization: "Bearer test-secret-token" },
    });
    expect(stopRes.status).toBe(200);
    const stopBody = (await stopRes.json()) as { recording: { status: string; fileSizeBytes: number } };
    expect(stopBody.recording.status).toBe("completed");
    expect(stopBody.recording.fileSizeBytes).toBeGreaterThan(0);

    // Stream full & Range 206 using ?token=...
    const fullRes = await fetch(`${baseUrl}${startBody.recording.streamPath}?token=test-secret-token`);
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("content-type")).toBe("video/mp2t");
    expect(fullRes.headers.get("accept-ranges")).toBe("bytes");
    const fullBuf = new Uint8Array(await fullRes.arrayBuffer());
    expect(fullBuf.length).toBe(stopBody.recording.fileSizeBytes);

    const rangeRes = await fetch(`${baseUrl}${startBody.recording.streamPath}?token=test-secret-token`, {
      headers: { Range: "bytes=0-187" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-187/${fullBuf.length}`);
    const partialBuf = new Uint8Array(await rangeRes.arrayBuffer());
    expect(partialBuf.length).toBe(188);
    expect(partialBuf[0]).toBe(fullBuf[0]);

    // Delete removes record and media file on disk
    const filePath = path.join(recordingsDir, startBody.recording.fileName);
    expect((await stat(filePath)).size).toBeGreaterThan(0);

    const delRes = await fetch(`${baseUrl}/api/recordings/${recId}`, {
      method: "DELETE",
      headers: { Authorization: "Bearer test-secret-token" },
    });
    expect(delRes.status).toBe(200);

    let exists = true;
    try {
      await stat(filePath);
    } catch {
      exists = false;
    }
    expect(exists).toBe(false);
  });

  test("schedules recording and persists across store reload", async () => {
    const startAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const endAt = new Date(Date.now() + 120 * 60_000).toISOString();
    const schedRes = await fetch(`${baseUrl}/api/recordings/schedule`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-secret-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        streamUrl,
        title: "Late Show",
        channelName: "News 1",
        startAt,
        endAt,
      }),
    });
    expect(schedRes.status).toBe(201);
    const { recording } = (await schedRes.json()) as { recording: { id: string; status: string } };
    expect(recording.status).toBe("scheduled");

    // Reload a fresh RecordingStore from stateDir to verify persistence
    const reloaded = new RecordingStore(recordingsDir, stateDir);
    await reloaded.init();
    const persisted = reloaded.get(recording.id);
    expect(persisted).toBeDefined();
    expect(persisted?.status).toBe("scheduled");
    expect(persisted?.title).toBe("Late Show");

    // Cleanup scheduled recording
    const delRes = await fetch(`${baseUrl}/api/recordings/${recording.id}`, {
      method: "DELETE",
      headers: { Authorization: "Bearer test-secret-token" },
    });
    expect(delRes.status).toBe(200);
  });

  test("gracefully handles unmounted /Volumes external drive without crashing", async () => {
    const missingVolDir = "/Volumes/NonExistentAstroDriveXYZ/AstroDVR";
    const missingStateDir = path.join(tmpDir, "unmounted-state");
    const unmountedServer = await createDvrServer({
      host: "127.0.0.1",
      port: 0,
      recordingsDir: missingVolDir,
      stateDir: missingStateDir,
      token: "",
      ffmpegPath: "ffmpeg",
      defaultDurationMinutes: 60,
      maxDurationMinutes: 720,
      schedulerIntervalMs: 5000,
    });
    const { port } = await unmountedServer.start();
    try {
      const hRes = await fetch(`http://127.0.0.1:${port}/health`);
      expect(hRes.status).toBe(200);
      const h = (await hRes.json()) as { ok: boolean; storageMounted: boolean };
      expect(h.ok).toBe(true);
      expect(h.storageMounted).toBe(false);

      const sRes = await fetch(`http://127.0.0.1:${port}/api/recordings/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ streamUrl, title: "Test", channelName: "Ch 1" }),
      });
      expect(sRes.status).toBe(503);
    } finally {
      await unmountedServer.close();
    }
  });
});
