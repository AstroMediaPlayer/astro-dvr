import path from "node:path";
import { createDvrServer } from "./server.js";
import type { DvrConfig } from "./types.js";

const recordingsDir = path.resolve(process.env.RECORDINGS_DIR || "./recordings");
const stateDir = process.env.STATE_DIR ? path.resolve(process.env.STATE_DIR) : recordingsDir;

const config: DvrConfig = {
  host: process.env.HOST || "0.0.0.0",
  port: Number(process.env.PORT || 8787),
  recordingsDir,
  stateDir,
  token: (process.env.ASTRO_DVR_TOKEN || "").trim(),
  ffmpegPath: process.env.FFMPEG_PATH || "ffmpeg",
  defaultDurationMinutes: Number(process.env.DEFAULT_DURATION_MINUTES || 120),
  maxDurationMinutes: Number(process.env.MAX_DURATION_MINUTES || 720),
  schedulerIntervalMs: Number(process.env.SCHEDULER_INTERVAL_MS || 5000),
};

const dvr = await createDvrServer(config);
const { host, port } = await dvr.start();
console.log(
  `[astro-dvr] Listening on http://${host}:${port} (recordings: ${config.recordingsDir}, state: ${config.stateDir}, auth: ${config.token ? "token" : "open-lan"})`
);

const shutdown = async (signal: string) => {
  console.log(`[astro-dvr] Received ${signal}, shutting down cleanly...`);
  await dvr.close();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
