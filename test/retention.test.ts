import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDvrServer, type DvrServerInstance } from "../src/server.js";
import { RecordingStore } from "../src/store.js";
import type { DvrConfig, RecordingRecord } from "../src/types.js";

const DAY = 86400_000;
let tmp: string;
let dvr: DvrServerInstance;
let base: string;
let recDir: string;
let stateDir: string;

const cfg = (rec: string, state: string, extra: Partial<DvrConfig> = {}): DvrConfig => ({
  host: "127.0.0.1", port: 0, recordingsDir: rec, stateDir: state, token: "", ffmpegPath: "ffmpeg",
  defaultDurationMinutes: 60, maxDurationMinutes: 720, schedulerIntervalMs: 60_000, cleanupIntervalMs: 3_600_000, ...extra,
});

function rec(id: string, ageDays: number, status: RecordingRecord["status"], extra: Partial<RecordingRecord> = {}): RecordingRecord {
  const end = new Date(Date.now() - ageDays * DAY);
  return {
    id, title: id, channelName: "Chan", status,
    startAt: new Date(end.getTime() - 3600_000).toISOString(), endAt: end.toISOString(), createdAt: new Date(end.getTime() - 3600_000).toISOString(),
    durationSec: 3600, fileSizeBytes: 4, fileName: id + ".ts", ...extra,
  };
}

async function seed(dir: string, state: string, records: RecordingRecord[], settings?: { autoDeleteDays?: number }) {
  await mkdir(dir, { recursive: true });
  await mkdir(state, { recursive: true });
  for (const r of records) await writeFile(path.join(dir, r.fileName), "data");
  await writeFile(path.join(state, ".astro-dvr-state.json"), JSON.stringify({ version: 1, recordings: records, ...(settings ? { settings } : {}) }));
}

async function exists(p: string) { try { await stat(p); return true; } catch { return false; } }
const json = async (r: Response) => (await r.json()) as any;
const listIds = async (b: string) => ((await json(await fetch(b + "/api/recordings"))).recordings as { id: string }[]).map((r) => r.id).sort();

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "astro-dvr-retention-"));
  recDir = path.join(tmp, "rec");
  stateDir = path.join(tmp, "state");
  await seed(recDir, stateDir, [
    rec("old-unlocked", 20, "completed"),
    rec("old-kept", 20, "completed", { keep: true }),
    rec("old-failed", 15, "failed"),
    rec("recent", 3, "completed"),
    rec("old-scheduled", -20, "scheduled"),
    rec("old-canceled", 20, "canceled"),
  ]);
  dvr = await createDvrServer(cfg(recDir, stateDir));
  const { port } = await dvr.start();
  base = "http://127.0.0.1:" + port;
  await dvr.runCleanup(); // startup sweep may still be in flight; wait for it
});
afterAll(async () => { await dvr.close(); await rm(tmp, { recursive: true, force: true }); });

test("defaults to autoDeleteDays 14 in settings, health and recordings list", async () => {
  expect(await json(await fetch(base + "/api/settings"))).toEqual({ autoDeleteDays: 14 });
  expect((await json(await fetch(base + "/health"))).autoDeleteDays).toBe(14);
  expect((await json(await fetch(base + "/api/recordings"))).autoDeleteDays).toBe(14);
});

test("startup sweep removes finished recordings older than 14 days, keeps kept/recent/scheduled", async () => {
  await new Promise((r) => setTimeout(r, 200));
  expect(await listIds(base)).toEqual(["old-canceled", "old-kept", "old-scheduled", "recent"]);
  expect(await exists(path.join(recDir, "old-unlocked.ts"))).toBe(false);
  expect(await exists(path.join(recDir, "old-failed.ts"))).toBe(false);
  expect(await exists(path.join(recDir, "old-kept.ts"))).toBe(true);
  expect(await exists(path.join(recDir, "recent.ts"))).toBe(true);
  const list = (await json(await fetch(base + "/api/recordings"))).recordings as { id: string; keep: boolean }[];
  expect(list.find((r) => r.id === "old-kept")!.keep).toBe(true);
  expect(list.find((r) => r.id === "recent")!.keep).toBe(false);
});

test("PATCH /api/recordings/:id toggles keep and persists it", async () => {
  const on = await fetch(base + "/api/recordings/recent", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keep: true }) });
  expect(on.status).toBe(200);
  expect((await json(on)).recording.keep).toBe(true);
  const reloaded = new RecordingStore(recDir, stateDir);
  await reloaded.init();
  expect(reloaded.get("recent")?.keep).toBe(true);

  const off = await fetch(base + "/api/recordings/recent", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keep: false }) });
  expect((await json(off)).recording.keep).toBe(false);

  const bad = await fetch(base + "/api/recordings/recent", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keep: "yes" }) });
  expect(bad.status).toBe(400);
  const missing = await fetch(base + "/api/recordings/nope", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keep: true }) });
  expect(missing.status).toBe(404);
});

test("PATCH /api/settings validates, persists, overrides env default, and sweeps immediately", async () => {
  for (const v of [-1, 1.5, "7", null]) {
    const r = await fetch(base + "/api/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ autoDeleteDays: v }) });
    expect(r.status).toBe(400);
  }
  // recent is 3 days old; setting 2 days should delete it now that it is unlocked
  const r = await fetch(base + "/api/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ autoDeleteDays: 2 }) });
  expect(r.status).toBe(200);
  expect((await json(r)).autoDeleteDays).toBe(2);
  expect(await listIds(base)).toEqual(["old-canceled", "old-kept", "old-scheduled"]);
  expect(await exists(path.join(recDir, "recent.ts"))).toBe(false);
  expect(await exists(path.join(recDir, "old-kept.ts"))).toBe(true);

  const saved = JSON.parse(await readFile(path.join(stateDir, ".astro-dvr-state.json"), "utf8"));
  expect(saved.settings.autoDeleteDays).toBe(2);
  const reloaded = new RecordingStore(recDir, stateDir);
  await reloaded.init();
  expect(reloaded.getSettings().autoDeleteDays).toBe(2);
  expect(reloaded.get("old-kept")?.keep).toBe(true);
});

test("persisted setting survives restart and overrides AUTO_DELETE_DAYS env default", async () => {
  await dvr.close();
  dvr = await createDvrServer(cfg(recDir, stateDir, { autoDeleteDays: 30 }));
  const { port } = await dvr.start();
  base = "http://127.0.0.1:" + port;
  expect(await json(await fetch(base + "/api/settings"))).toEqual({ autoDeleteDays: 2 });
});

test("autoDeleteDays 0 disables cleanup, even for very old unlocked recordings", async () => {
  const r2 = path.join(tmp, "rec0");
  const s2 = path.join(tmp, "state0");
  await seed(r2, s2, [rec("ancient", 400, "completed")]);
  const d0 = await createDvrServer(cfg(r2, s2, { autoDeleteDays: 0 }));
  const { port } = await d0.start();
  const b0 = "http://127.0.0.1:" + port;
  try {
    expect(await d0.runCleanup()).toEqual([]);
    expect(await listIds(b0)).toEqual(["ancient"]);
    const p = await fetch(b0 + "/api/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ autoDeleteDays: 0 }) });
    expect((await json(p)).autoDeleteDays).toBe(0);
    expect(await listIds(b0)).toEqual(["ancient"]);
    expect(await exists(path.join(r2, "ancient.ts"))).toBe(true);
    // Re-enable: 14 days removes the ancient one
    const p2 = await fetch(b0 + "/api/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ autoDeleteDays: 14 }) });
    expect((await json(p2)).autoDeleted).toBe(1);
    expect(await listIds(b0)).toEqual([]);
  } finally {
    await d0.close();
  }
});

test("env AUTO_DELETE_DAYS default applies when no setting was saved; missing file is fine", async () => {
  const r3 = path.join(tmp, "rec3");
  const s3 = path.join(tmp, "state3");
  await seed(r3, s3, [rec("ten-days", 10, "completed"), rec("ten-days-kept", 10, "completed", { keep: true })]);
  const d3 = await createDvrServer(cfg(r3, s3, { autoDeleteDays: 7 }));
  const { port } = await d3.start();
  try {
    await d3.runCleanup();
    expect(await listIds("http://127.0.0.1:" + port)).toEqual(["ten-days-kept"]);
    await rm(path.join(r3, "ten-days-kept.ts"), { force: true }); // ENOENT ignored on delete
    await d3.store.setKeep("ten-days-kept", false);
    expect(await d3.runCleanup()).toEqual(["ten-days-kept"]);
  } finally {
    await d3.close();
  }
});
