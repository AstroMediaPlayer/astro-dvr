import { createReadStream } from "node:fs";
import { stat, statfs } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { DvrRecorder } from "./recorder.js";
import {
  ensureStorageMounted,
  RecordingStore,
  resolveSafeFilePath,
  toPublicRecording,
} from "./store.js";
import { isValidAutoDeleteDays } from "./store.js";
import type { DvrConfig, ScheduleRecordingInput, StartRecordingInput } from "./types.js";

export const DEFAULT_AUTO_DELETE_DAYS = 14;
export const DEFAULT_CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

export const VERSION = "1.0.0";

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  });
  res.end(payload);
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 1024 * 1024) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}

function isAuthorized(req: IncomingMessage, url: URL, expectedToken: string): boolean {
  if (!expectedToken) return true;
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ") && auth.slice(7).trim() === expectedToken) {
    return true;
  }
  const queryToken = url.searchParams.get("token");
  if (queryToken && queryToken === expectedToken) {
    return true;
  }
  return false;
}

async function getDiskStats(dir: string): Promise<{ freeBytes: number; totalBytes: number }> {
  try {
    const info = await statfs(dir);
    return {
      freeBytes: Number(info.bavail) * Number(info.bsize),
      totalBytes: Number(info.blocks) * Number(info.bsize),
    };
  } catch {
    return { freeBytes: 0, totalBytes: 0 };
  }
}

export interface DvrServerInstance {
  server: http.Server;
  store: RecordingStore;
  recorder: DvrRecorder;
  start(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
  runCleanup(): Promise<string[]>;
  getAutoDeleteDays(): number;
}

export async function createDvrServer(config: DvrConfig): Promise<DvrServerInstance> {
  const store = new RecordingStore(config.recordingsDir, config.stateDir);
  await store.init();
  const recorder = new DvrRecorder(store, config);

  const envDefaultDays = isValidAutoDeleteDays(config.autoDeleteDays)
    ? (config.autoDeleteDays as number)
    : DEFAULT_AUTO_DELETE_DAYS;

  const getAutoDeleteDays = (): number => {
    const stored = store.getSettings().autoDeleteDays;
    return isValidAutoDeleteDays(stored) ? stored : envDefaultDays;
  };

  let cleanupRunning: Promise<string[]> | null = null;
  const runCleanup = (): Promise<string[]> => {
    if (cleanupRunning) return cleanupRunning;
    cleanupRunning = (async () => {
      const days = getAutoDeleteDays();
      if (!(days > 0)) return [];
      // Never sweep while the recordings drive is unavailable.
      if (!(await ensureStorageMounted(config.recordingsDir))) return [];
      const removed = await store.removeExpired(Date.now() - days * DAY_MS);
      for (const rec of removed) {
        try {
          await store.deleteMediaFile(rec.fileName);
        } catch (err) {
          console.warn("[astro-dvr] Auto-delete could not remove file for " + rec.id + ":", err);
        }
      }
      if (removed.length > 0) {
        console.log("[astro-dvr] Auto-delete removed " + removed.length + " recording(s) older than " + days + " day(s)");
      }
      return removed.map((r) => r.id);
    })().finally(() => {
      cleanupRunning = null;
    });
    return cleanupRunning;
  };

  let cleanupTimer: ReturnType<typeof setInterval> | null = null;

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
        });
        res.end();
        return;
      }

      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = url.pathname;

      if (!isAuthorized(req, url, config.token)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }

      // GET /health
      if (req.method === "GET" && pathname === "/health") {
        let storageTimedOut = false;
        const mountedCheck = Promise.race([
          ensureStorageMounted(config.recordingsDir),
          new Promise<boolean>((resolve) =>
            setTimeout(() => {
              storageTimedOut = true;
              resolve(false);
            }, 1500)
          ),
        ]);
        const [ffmpegOk, storageMounted] = await Promise.all([
          recorder.checkFfmpeg(),
          mountedCheck,
        ]);
        const disk = storageMounted
          ? await getDiskStats(config.recordingsDir)
          : { freeBytes: 0, totalBytes: 0 };
        sendJson(res, 200, {
          ok: true,
          name: "astro-dvr",
          version: VERSION,
          ffmpeg: ffmpegOk,
          storageMounted,
          ...(storageTimedOut
            ? { storageWarning: "Storage access timed out — check drive mount or macOS Files & Folders permission" }
            : {}),
          recordingsDir: config.recordingsDir,
          freeBytes: disk.freeBytes,
          totalBytes: disk.totalBytes,
          activeRecordings: recorder.getActiveCount(),
          scheduledRecordings: recorder.getScheduledCount(),
          autoDeleteDays: getAutoDeleteDays(),
        });
        return;
      }

      // GET /api/recordings
      if (req.method === "GET" && pathname === "/api/recordings") {
        const list = await recorder.listWithLiveStats();
        sendJson(res, 200, { recordings: list.map(toPublicRecording), autoDeleteDays: getAutoDeleteDays() });
        return;
      }

      // GET /api/settings
      if (req.method === "GET" && pathname === "/api/settings") {
        sendJson(res, 200, { autoDeleteDays: getAutoDeleteDays() });
        return;
      }

      // PATCH (or POST) /api/settings
      if ((req.method === "PATCH" || req.method === "POST") && pathname === "/api/settings") {
        let body: { autoDeleteDays?: unknown };
        try {
          body = await readJsonBody<{ autoDeleteDays?: unknown }>(req);
        } catch {
          sendJson(res, 400, { ok: false, error: "Invalid JSON body" });
          return;
        }
        if (!isValidAutoDeleteDays(body.autoDeleteDays)) {
          sendJson(res, 400, { ok: false, error: "Invalid autoDeleteDays: must be a non-negative integer (0 = never)" });
          return;
        }
        await store.setSettings({ autoDeleteDays: body.autoDeleteDays });
        const deleted = await runCleanup();
        sendJson(res, 200, { ok: true, autoDeleteDays: getAutoDeleteDays(), autoDeleted: deleted.length });
        return;
      }

      // PATCH /api/recordings/:id  { keep: boolean }
      const patchMatch = /^\/api\/recordings\/([^/]+)$/.exec(pathname);
      if (req.method === "PATCH" && patchMatch) {
        const id = decodeURIComponent(patchMatch[1]);
        if (!store.get(id)) {
          sendJson(res, 404, { ok: false, error: "Recording not found" });
          return;
        }
        let body: { keep?: unknown };
        try {
          body = await readJsonBody<{ keep?: unknown }>(req);
        } catch {
          sendJson(res, 400, { ok: false, error: "Invalid JSON body" });
          return;
        }
        if (typeof body.keep !== "boolean") {
          sendJson(res, 400, { ok: false, error: "Invalid keep: must be a boolean" });
          return;
        }
        const updated = await store.setKeep(id, body.keep);
        if (!updated) {
          sendJson(res, 404, { ok: false, error: "Recording not found" });
          return;
        }
        sendJson(res, 200, { ok: true, recording: toPublicRecording(updated) });
        return;
      }

      // POST /api/recordings/start
      if (req.method === "POST" && pathname === "/api/recordings/start") {
        const body = await readJsonBody<StartRecordingInput>(req);
        const rec = await recorder.startRecording(body);
        sendJson(res, 201, { ok: true, recording: toPublicRecording(rec) });
        return;
      }

      // POST /api/recordings/schedule
      if (req.method === "POST" && pathname === "/api/recordings/schedule") {
        const body = await readJsonBody<ScheduleRecordingInput>(req);
        const rec = await recorder.scheduleRecording(body);
        sendJson(res, 201, { ok: true, recording: toPublicRecording(rec) });
        return;
      }

      // POST /api/recordings/:id/stop
      const stopMatch = /^\/api\/recordings\/([^/]+)\/stop$/.exec(pathname);
      if (req.method === "POST" && stopMatch) {
        const id = decodeURIComponent(stopMatch[1]);
        const rec = await recorder.stopRecording(id);
        sendJson(res, 200, { ok: true, recording: toPublicRecording(rec) });
        return;
      }

      // GET / HEAD /api/recordings/:id/stream
      const streamMatch = /^\/api\/recordings\/([^/]+)\/stream$/.exec(pathname);
      if ((req.method === "GET" || req.method === "HEAD") && streamMatch) {
        const id = decodeURIComponent(streamMatch[1]);
        const rec = store.get(id);
        if (!rec) {
          sendJson(res, 404, { ok: false, error: "Recording not found" });
          return;
        }
        const filePath = resolveSafeFilePath(config.recordingsDir, rec.fileName);
        if (!filePath) {
          sendJson(res, 400, { ok: false, error: "Invalid recording file path" });
          return;
        }
        let fileStat;
        try {
          fileStat = await stat(filePath);
        } catch {
          sendJson(res, 404, { ok: false, error: "Recording file not found on disk" });
          return;
        }
        const fileSize = fileStat.size;
        const rangeHeader = req.headers.range;

        if (rangeHeader) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
          if (!match) {
            res.writeHead(416, { "Content-Range": `bytes */${fileSize}` });
            res.end();
            return;
          }
          let start = match[1] ? parseInt(match[1], 10) : 0;
          let end = match[2] ? parseInt(match[2], 10) : fileSize - 1;
          if (!match[1] && match[2]) {
            const suffix = parseInt(match[2], 10);
            start = Math.max(0, fileSize - suffix);
            end = fileSize - 1;
          }
          if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
            res.writeHead(416, { "Content-Range": `bytes */${fileSize}` });
            res.end();
            return;
          }
          end = Math.min(end, fileSize - 1);
          const chunkSize = end - start + 1;
          res.writeHead(206, {
            "Content-Type": "video/mp2t",
            "Content-Range": `bytes ${start}-${end}/${fileSize}`,
            "Accept-Ranges": "bytes",
            "Content-Length": chunkSize,
            "Access-Control-Allow-Origin": "*",
          });
          if (req.method === "HEAD") {
            res.end();
            return;
          }
          createReadStream(filePath, { start, end }).pipe(res);
          return;
        }

        res.writeHead(200, {
          "Content-Type": "video/mp2t",
          "Content-Length": fileSize,
          "Accept-Ranges": "bytes",
          "Access-Control-Allow-Origin": "*",
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        createReadStream(filePath).pipe(res);
        return;
      }

      // DELETE /api/recordings/:id
      const deleteMatch = /^\/api\/recordings\/([^/]+)$/.exec(pathname);
      if (req.method === "DELETE" && deleteMatch) {
        const id = decodeURIComponent(deleteMatch[1]);
        const ok = await recorder.deleteRecording(id);
        if (!ok) {
          sendJson(res, 404, { ok: false, error: "Recording not found" });
          return;
        }
        sendJson(res, 200, { ok: true, deleted: id });
        return;
      }

      sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Internal server error";
      const status = msg.startsWith("Storage not mounted")
        ? 503
        : msg.startsWith("Invalid") || msg.includes("past")
          ? 400
          : msg === "Recording not found"
            ? 404
            : 500;
      sendJson(res, status, { ok: false, error: msg });
    }
  });

  return {
    server,
    store,
    recorder,
    start() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, config.host, () => {
          server.off("error", reject);
          recorder.startScheduler();
          void runCleanup().catch((err) => console.warn("[astro-dvr] Auto-delete sweep failed:", err));
          cleanupTimer = setInterval(() => {
            void runCleanup().catch((err) => console.warn("[astro-dvr] Auto-delete sweep failed:", err));
          }, config.cleanupIntervalMs && config.cleanupIntervalMs > 0 ? config.cleanupIntervalMs : DEFAULT_CLEANUP_INTERVAL_MS);
          cleanupTimer.unref?.();
          const addr = server.address();
          const actualPort = typeof addr === "object" && addr ? addr.port : config.port;
          resolve({ host: config.host, port: actualPort });
        });
      });
    },
    runCleanup,
    getAutoDeleteDays,
    async close() {
      if (cleanupTimer) {
        clearInterval(cleanupTimer);
        cleanupTimer = null;
      }
      await recorder.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
