import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import {
  buildRecordingFileName,
  ensureStorageMounted,
  RecordingStore,
  resolveSafeFilePath,
} from "./store.js";
import type {
  DvrConfig,
  RecordingRecord,
  ScheduleRecordingInput,
  StartRecordingInput,
} from "./types.js";

interface ActiveJob {
  id: string;
  child: ChildProcess;
  startedAtMs: number;
  stopTimer: ReturnType<typeof setTimeout> | null;
  stopping: boolean;
  stderrChunks: string[];
  exitPromise: Promise<void>;
}

/** Same local weekday and clock time, 7 days later (setDate keeps local time across DST changes). Skips ahead if still in the past. */
export function nextWeeklyWindow(startMs: number, endMs: number, nowMs: number): { start: number; end: number } {
  const duration = Math.max(60_000, endMs - startMs);
  const s = new Date(startMs);
  do {
    s.setDate(s.getDate() + 7);
  } while (s.getTime() + duration <= nowMs + 5_000);
  return { start: s.getTime(), end: s.getTime() + duration };
}

export function isValidStreamUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/** HLS playlist inputs (.m3u8, ignoring query/hash). */
export function isHlsInput(streamUrl: string): boolean {
  try {
    return new URL(streamUrl).pathname.toLowerCase().endsWith(".m3u8");
  } catch {
    return /\.m3u8(?:[?#]|$)/i.test(streamUrl);
  }
}

export const DEFAULT_USER_AGENT = "VLC/3.0.21 LibVLC/3.0.21";

/** TLS certificate checks for https inputs are off unless ASTRO_DVR_TLS_VERIFY=1. */
export function tlsVerifyDisabled(): boolean {
  return process.env.ASTRO_DVR_TLS_VERIFY !== "1";
}

export const CA_BUNDLES = [
  "/etc/ssl/cert.pem",
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/usr/local/share/certs/ca-root-nss.crt",
];

/** Point OpenSSL at the system CA bundle when the caller did not choose one. */
export function ffmpegEnv(base: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync): NodeJS.ProcessEnv {
  const env = { ...base };
  if (!env.SSL_CERT_FILE) {
    // macOS, then common Linux/NAS locations, so static FFmpeg builds (which look for CAs under a
    // build-time path) can verify the playlist host and the separate HLS segment hosts.
    for (const candidate of CA_BUNDLES) {
      if (exists(candidate)) { env.SSL_CERT_FILE = candidate; break; }
    }
  }
  return env;
}

export function buildFfmpegArgs(
  streamUrl: string,
  outputPath: string,
  headers?: Record<string, string>
): string[] {
  const args: string[] = ["-hide_banner", "-loglevel", "error"];
  const isHttp = streamUrl.startsWith("http://") || streamUrl.startsWith("https://");
  // -reconnect wraps the input in FFmpeg's http reconnect layer. For an HLS playlist that layer
  // re-opens the .m3u8 at end-of-file and the HLS demuxer never gets to fetch segments
  // ("Error when loading first segment", 0 bytes written). HLS reloads its playlist by itself.
  if (isHttp && !isHlsInput(streamUrl)) {
    args.push("-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5");
  }
  // Static macOS FFmpeg builds (OpenSSL) look for CAs under a build-time path missing on the Mac,
  // and some stream hosts use mismatched/self-signed certificates, so https inputs skip verification by default.
  if (streamUrl.startsWith("https://") && tlsVerifyDisabled()) {
    args.push("-tls_verify", "0");
  }
  const hasUa = !!headers && Object.keys(headers).some((k) => k.toLowerCase() === "user-agent");
  if (headers && typeof headers === "object") {
    const entries = Object.entries(headers).filter(
      ([k, v]) => typeof k === "string" && typeof v === "string" && k.trim().length > 0
    );
    const uaEntry = entries.find(([k]) => k.toLowerCase() === "user-agent");
    if (uaEntry) {
      args.push("-user_agent", uaEntry[1]);
    }
    const extra = entries.filter(([k]) => k.toLowerCase() !== "user-agent");
    if (extra.length > 0) {
      const headerStr = extra.map(([k, v]) => `${k}: ${v}`).join("\r\n") + "\r\n";
      args.push("-headers", headerStr);
    }
  }
  // Many live stream servers reject FFmpeg's default Lavf/... User-Agent.
  if (isHttp && !hasUa) args.push("-user_agent", DEFAULT_USER_AGENT);
  args.push("-i", streamUrl, "-c", "copy", "-f", "mpegts", "-y", outputPath);
  return args;
}

export class DvrRecorder {
  private active = new Map<string, ActiveJob>();
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private ffmpegAvailableCache: boolean | null = null;

  constructor(
    public readonly store: RecordingStore,
    public readonly config: DvrConfig
  ) {}

  async checkFfmpeg(): Promise<boolean> {
    if (this.ffmpegAvailableCache !== null) return this.ffmpegAvailableCache;
    const ok = await new Promise<boolean>((resolve) => {
      try {
        const proc = spawn(this.config.ffmpegPath, ["-version"], {
          stdio: "ignore",
        });
        proc.on("error", () => resolve(false));
        proc.on("close", (code) => resolve(code === 0));
      } catch {
        resolve(false);
      }
    });
    this.ffmpegAvailableCache = ok;
    return ok;
  }

  startScheduler(): void {
    if (this.schedulerTimer) return;
    this.schedulerTimer = setInterval(() => {
      void this.tickScheduler();
    }, this.config.schedulerIntervalMs);
    this.schedulerTimer.unref?.();
    void this.tickScheduler();
  }

  stopScheduler(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  async shutdown(): Promise<void> {
    this.stopScheduler();
    const ids = Array.from(this.active.keys());
    await Promise.all(ids.map((id) => this.stopRecording(id).catch(() => undefined)));
  }

  getActiveCount(): number {
    return this.active.size;
  }

  getScheduledCount(): number {
    return this.store.list().filter((r) => r.status === "scheduled").length;
  }

  async startRecording(input: StartRecordingInput): Promise<RecordingRecord> {
    if (!input.streamUrl || !isValidStreamUrl(input.streamUrl)) {
      throw new Error("Invalid streamUrl: must be an http:// or https:// URL");
    }
    const mounted = await ensureStorageMounted(this.store.recordingsDir);
    if (!mounted) {
      throw new Error(`Storage not mounted: ${this.store.recordingsDir}`);
    }

    const title = (input.title || "").trim() || (input.channelName || "").trim() || "Live Recording";
    const channelName = (input.channelName || "").trim() || "Live TV";

    const nowMs = Date.now();
    let endMs: number;
    if (input.endAt && Number.isFinite(Date.parse(input.endAt))) {
      endMs = Date.parse(input.endAt);
      if (endMs <= nowMs + 5_000) {
        endMs = nowMs + this.config.defaultDurationMinutes * 60_000;
      }
    } else {
      const mins = Math.max(
        1,
        Math.min(
          this.config.maxDurationMinutes,
          Number.isFinite(input.durationMinutes) && (input.durationMinutes as number) > 0
            ? (input.durationMinutes as number)
            : this.config.defaultDurationMinutes
        )
      );
      endMs = nowMs + mins * 60_000;
    }

    const maxEndMs = nowMs + this.config.maxDurationMinutes * 60_000;
    if (endMs > maxEndMs) endMs = maxEndMs;

    const id = crypto.randomUUID();
    const fileName = buildRecordingFileName(channelName, title, id, new Date(nowMs));
    const record: RecordingRecord = {
      id,
      title,
      channelName,
      ...(input.channelLogo ? { channelLogo: input.channelLogo } : {}),
      status: "recording",
      startAt: new Date(nowMs).toISOString(),
      endAt: new Date(endMs).toISOString(),
      createdAt: new Date(nowMs).toISOString(),
      durationSec: 0,
      fileSizeBytes: 0,
      fileName,
      streamUrl: input.streamUrl,
      ...(input.headers ? { headers: input.headers } : {}),
    };

    await this.store.upsert(record);
    this.launchFfmpeg(record, endMs - nowMs);
    return record;
  }

  async scheduleRecording(input: ScheduleRecordingInput): Promise<RecordingRecord> {
    if (!input.streamUrl || !isValidStreamUrl(input.streamUrl)) {
      throw new Error("Invalid streamUrl: must be an http:// or https:// URL");
    }
    const startMs = Date.parse(input.startAt);
    const endMs = Date.parse(input.endAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      throw new Error("Invalid schedule times: endAt must be after startAt");
    }
    const prePadSec = Math.max(0, Math.min(3600, Math.floor(input.prePadSec ?? 0)));
    const postPadSec = Math.max(0, Math.min(3600, Math.floor(input.postPadSec ?? 0)));
    const effectiveStartMs = startMs - prePadSec * 1000;
    const effectiveEndMs = endMs + postPadSec * 1000;
    const recurrence = input.recurrence === "weekly" ? "weekly" : "none";
    if (effectiveEndMs <= Date.now() + 5_000 && recurrence !== "weekly") {
      throw new Error("Scheduled end time is already in the past");
    }
    if (input.recurrence !== undefined && input.recurrence !== "none" && input.recurrence !== "weekly") {
      throw new Error("Invalid recurrence: use 'none' or 'weekly'");
    }

    const title = (input.title || "").trim() || (input.channelName || "").trim() || "Scheduled Recording";
    const channelName = (input.channelName || "").trim() || "Live TV";
    const id = crypto.randomUUID();
    const fileName = buildRecordingFileName(channelName, title, id, new Date(effectiveStartMs));

    const record: RecordingRecord = {
      id,
      title,
      channelName,
      ...(input.channelLogo ? { channelLogo: input.channelLogo } : {}),
      status: "scheduled",
      startAt: new Date(effectiveStartMs).toISOString(),
      endAt: new Date(effectiveEndMs).toISOString(),
      createdAt: new Date().toISOString(),
      durationSec: 0,
      fileSizeBytes: 0,
      fileName,
      streamUrl: input.streamUrl,
      ...(input.headers ? { headers: input.headers } : {}),
      prePadSec,
      postPadSec,
      recurrence,
      scheduledStartAt: new Date(effectiveStartMs).toISOString(),
    };
    // A weekly show already airing (or already over) is recorded from now; a show that ended rolls to next week.
    if (recurrence === "weekly" && effectiveEndMs <= Date.now() + 5_000) {
      const next = nextWeeklyWindow(effectiveStartMs, effectiveEndMs, Date.now());
      record.startAt = new Date(next.start).toISOString();
      record.endAt = new Date(next.end).toISOString();
      record.scheduledStartAt = record.startAt;
      record.fileName = buildRecordingFileName(channelName, title, id, new Date(next.start));
    }

    await this.store.upsert(record);
    if (Date.parse(record.startAt) <= Date.now()) {
      await this.tickScheduler();
    }
    return this.store.get(id) ?? record;
  }

  /** Weekly series: add next week's occurrence unless one is already scheduled for that time. */
  private async queueNextWeekly(rec: RecordingRecord): Promise<void> {
    const baseStart = Date.parse(rec.scheduledStartAt ?? rec.startAt);
    if (!Number.isFinite(baseStart)) return;
    const plannedEnd = Date.parse(rec.endAt);
    const next = nextWeeklyWindow(baseStart, Number.isFinite(plannedEnd) && plannedEnd > baseStart ? plannedEnd : baseStart + 3600_000, Date.now());
    const exists = this.store.list().some((r) => r.status === "scheduled" && r.recurrence === "weekly" && r.streamUrl === rec.streamUrl && r.title === rec.title && Math.abs(Date.parse(r.startAt) - next.start) < 60_000);
    if (exists || !rec.streamUrl) return;
    const id = crypto.randomUUID();
    const nextRec: RecordingRecord = {
      id,
      title: rec.title,
      channelName: rec.channelName,
      ...(rec.channelLogo ? { channelLogo: rec.channelLogo } : {}),
      status: "scheduled",
      startAt: new Date(next.start).toISOString(),
      endAt: new Date(next.end).toISOString(),
      createdAt: new Date().toISOString(),
      durationSec: 0,
      fileSizeBytes: 0,
      fileName: buildRecordingFileName(rec.channelName, rec.title, id, new Date(next.start)),
      streamUrl: rec.streamUrl,
      ...(rec.headers ? { headers: rec.headers } : {}),
      prePadSec: rec.prePadSec,
      postPadSec: rec.postPadSec,
      recurrence: "weekly",
      scheduledStartAt: new Date(next.start).toISOString(),
    };
    await this.store.upsert(nextRec);
  }

  async tickScheduler(): Promise<void> {
    const now = Date.now();
    const scheduled = this.store.list().filter((r) => r.status === "scheduled");
    for (const rec of scheduled) {
      const startMs = Date.parse(rec.startAt);
      const endMs = Date.parse(rec.endAt);
      if (endMs <= now) {
        if (rec.recurrence === "weekly") await this.queueNextWeekly(rec);
        rec.status = "failed";
        rec.error = "Missed scheduled recording window";
        await this.store.upsert(rec);
        continue;
      }
      if (startMs <= now && !this.active.has(rec.id)) {
        if (!rec.streamUrl) {
          rec.status = "failed";
          rec.error = "Missing streamUrl for scheduled recording";
          await this.store.upsert(rec);
          continue;
        }
        const mounted = await ensureStorageMounted(this.store.recordingsDir);
        if (!mounted) {
          rec.error = `Waiting for storage drive: ${this.store.recordingsDir}`;
          await this.store.upsert(rec);
          continue;
        }
        if (rec.recurrence === "weekly") await this.queueNextWeekly(rec);
        rec.error = undefined;
        rec.status = "recording";
        rec.scheduledStartAt = rec.scheduledStartAt ?? rec.startAt;
        rec.startAt = new Date(now).toISOString();
        await this.store.upsert(rec);
        this.launchFfmpeg(rec, Math.max(5_000, endMs - now));
      }
    }
  }

  private launchFfmpeg(record: RecordingRecord, maxDurationMs: number): void {
    const outputPath = resolveSafeFilePath(this.store.recordingsDir, record.fileName);
    if (!outputPath) {
      record.status = "failed";
      record.error = "Invalid output file path";
      void this.store.upsert(record);
      return;
    }

    const args = buildFfmpegArgs(record.streamUrl ?? "", outputPath, record.headers);
    const child = spawn(this.config.ffmpegPath, args, {
      stdio: ["pipe", "ignore", "pipe"],
      env: ffmpegEnv(),
    });

    const stderrChunks: string[] = [];
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 20) {
        stderrChunks.push(chunk.toString("utf8"));
      }
    });

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const job: ActiveJob = {
      id: record.id,
      child,
      startedAtMs: Date.now(),
      stopTimer: null,
      stopping: false,
      stderrChunks,
      exitPromise,
    };

    job.stopTimer = setTimeout(() => {
      void this.stopRecording(record.id);
    }, maxDurationMs);
    job.stopTimer.unref?.();

    this.active.set(record.id, job);

    const finalize = async (code: number | null, errMsg?: string) => {
      if (job.stopTimer) {
        clearTimeout(job.stopTimer);
        job.stopTimer = null;
      }
      this.active.delete(record.id);

      const current = this.store.get(record.id);
      if (current && current.status === "recording") {
        let size = 0;
        try {
          const st = await stat(outputPath);
          size = st.size;
        } catch {
          size = 0;
        }
        current.fileSizeBytes = size;
        current.durationSec = Math.max(0, Math.round((Date.now() - job.startedAtMs) / 1000));
        current.endAt = new Date().toISOString();

        if (job.stopping || code === 0) {
          current.status = "completed";
        } else if (size > 0 && code !== null) {
          current.status = "completed";
          const msg = (errMsg || stderrChunks.join("").trim()).slice(0, 200);
          if (msg) current.error = `Stream ended early: ${msg}`;
        } else {
          current.status = "failed";
          const msg = (errMsg || stderrChunks.join("").trim() || `ffmpeg exited with code ${code}`).slice(0, 200);
          current.error = msg;
        }
        await this.store.upsert(current);
      }
      resolveExit();
    };

    child.on("error", (err) => {
      void finalize(null, err.message);
    });

    child.on("close", (code) => {
      void finalize(code);
    });
  }

  async stopRecording(id: string): Promise<RecordingRecord> {
    const rec = this.store.get(id);
    if (!rec) {
      throw new Error("Recording not found");
    }
    const job = this.active.get(id);
    if (!job) {
      if (rec.status === "scheduled") {
        rec.status = "canceled";
        await this.store.upsert(rec);
      }
      return rec;
    }

    job.stopping = true;
    if (job.stopTimer) {
      clearTimeout(job.stopTimer);
      job.stopTimer = null;
    }

    try {
      job.child.stdin?.write("q\n");
    } catch {
      // ignore
    }
    try {
      job.child.kill("SIGINT");
    } catch {
      // ignore
    }

    const killTimer = setTimeout(() => {
      try {
        job.child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 5_000);
    killTimer.unref?.();

    await job.exitPromise;
    clearTimeout(killTimer);
    return this.store.get(id) ?? rec;
  }

  async deleteRecording(id: string): Promise<boolean> {
    const rec = this.store.get(id);
    if (!rec) return false;
    if (this.active.has(id)) {
      await this.stopRecording(id);
    }
    const removed = await this.store.remove(id);
    if (removed) {
      await this.store.deleteMediaFile(removed.fileName);
    }
    return true;
  }

  async listWithLiveStats(): Promise<RecordingRecord[]> {
    const list = this.store.list();
    for (const rec of list) {
      const job = this.active.get(rec.id);
      if (job && rec.status === "recording") {
        rec.durationSec = Math.max(0, Math.round((Date.now() - job.startedAtMs) / 1000));
        await this.store.refreshFileSize(rec.id);
      }
    }
    return list;
  }
}
