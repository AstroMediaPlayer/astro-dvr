
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDvrServer, type DvrServerInstance } from "../src/server.js";
import { nextWeeklyWindow } from "../src/recorder.js";
import { RecordingStore } from "../src/store.js";

let tmp: string;
let dvr: DvrServerInstance;
let base: string;
beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "astro-dvr-weekly-"));
  dvr = await createDvrServer({ host: "127.0.0.1", port: 0, recordingsDir: path.join(tmp, "rec"), stateDir: path.join(tmp, "state"), token: "", ffmpegPath: "ffmpeg", defaultDurationMinutes: 60, maxDurationMinutes: 720, schedulerIntervalMs: 60_000 });
  const { port } = await dvr.start();
  base = `http://127.0.0.1:${port}`;
});
afterAll(async () => { await dvr.close(); await rm(tmp, { recursive: true, force: true }); });

test("weekly schedule queues next week's occurrence when it starts and persists it; delete stops the series", async () => {
  const start = new Date(Date.now() - 60_000);
  const end = new Date(Date.now() + 30 * 60_000);
  const res = await fetch(base + "/api/recordings/schedule", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ streamUrl: "http://127.0.0.1:9/live.ts", title: "Weekly Show", channelName: "Chan A", startAt: start.toISOString(), endAt: end.toISOString(), recurrence: "weekly" }) });
  expect(res.status).toBe(201);
  const { recording } = (await res.json()) as { recording: { id: string; recurrence?: string } };
  expect(recording.recurrence).toBe("weekly");
  await new Promise((r) => setTimeout(r, 1500));
  const list = ((await (await fetch(base + "/api/recordings")).json()) as { recordings: { id: string; status: string; title: string; startAt: string; recurrence?: string }[] }).recordings;
  const next = list.find((r) => r.status === "scheduled" && r.title === "Weekly Show" && r.recurrence === "weekly");
  expect(next).toBeDefined();
  const expected = nextWeeklyWindow(start.getTime(), end.getTime(), Date.now());
  expect(Math.abs(Date.parse(next!.startAt) - expected.start)).toBeLessThan(2000);
  expect(new Date(next!.startAt).getDay()).toBe(start.getDay());
  expect(new Date(next!.startAt).getHours()).toBe(start.getHours());

  const reloaded = new RecordingStore(path.join(tmp, "rec"), path.join(tmp, "state"));
  await reloaded.init();
  expect(reloaded.get(next!.id)?.recurrence).toBe("weekly");
  expect(reloaded.get(next!.id)?.status).toBe("scheduled");

  // Stop the running occurrence (keeps the series), then cancel the next scheduled one (stops the series).
  const running = list.find((r) => r.title === "Weekly Show" && r.id !== next!.id);
  if (running) await fetch(base + "/api/recordings/" + running.id + "/stop", { method: "POST" });
  const del = await fetch(base + "/api/recordings/" + next!.id, { method: "DELETE" });
  expect(del.status).toBe(200);
  await dvr.recorder.tickScheduler();
  const after = ((await (await fetch(base + "/api/recordings")).json()) as { recordings: { status: string; title: string }[] }).recordings;
  expect(after.some((r) => r.title === "Weekly Show" && r.status === "scheduled")).toBe(false);
});

test("weekly schedule for a show that already ended rolls to next week", async () => {
  const start = new Date(Date.now() - 3 * 3600_000);
  const end = new Date(Date.now() - 2 * 3600_000);
  const res = await fetch(base + "/api/recordings/schedule", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ streamUrl: "http://127.0.0.1:9/live.ts", title: "Past Show", channelName: "Chan B", startAt: start.toISOString(), endAt: end.toISOString(), recurrence: "weekly" }) });
  expect(res.status).toBe(201);
  const { recording } = (await res.json()) as { recording: { status: string; startAt: string; recurrence?: string } };
  expect(recording.status).toBe("scheduled");
  expect(recording.recurrence).toBe("weekly");
  expect(Date.parse(recording.startAt)).toBeGreaterThan(Date.now());
  expect(new Date(recording.startAt).getHours()).toBe(start.getHours());
});
