import { access, constants, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PublicRecording, RecordingRecord } from "./types.js";

const STATE_FILE = ".astro-dvr-state.json";

export interface StoredSettings {
  autoDeleteDays?: number;
}

interface PersistedState {
  version: 1;
  recordings: RecordingRecord[];
  settings?: StoredSettings;
}

export function isValidAutoDeleteDays(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 36500;
}

export async function ensureStorageMounted(recordingsDir: string): Promise<boolean> {
  const resolved = path.resolve(recordingsDir);
  // On macOS, never attempt to create a mount point directly under /Volumes/<Name> if the drive isn't mounted
  const volMatch = /^\/Volumes\/([^/]+)(?:\/|$)/.exec(resolved);
  if (volMatch) {
    const mountRoot = `/Volumes/${volMatch[1]}`;
    try {
      const st = await stat(mountRoot);
      if (!st.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  try {
    await mkdir(resolved, { recursive: true });
    await access(resolved, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveSafeFilePath(recordingsDir: string, fileName: string): string | null {
  if (!fileName || fileName.includes("\0") || fileName.includes("/") || fileName.includes("\\")) {
    return null;
  }
  if (fileName === "." || fileName === ".." || fileName === STATE_FILE) {
    return null;
  }
  const root = path.resolve(recordingsDir);
  const target = path.resolve(root, fileName);
  if (!target.startsWith(root + path.sep)) {
    return null;
  }
  return target;
}

export function sanitizeFilePart(input: string, maxLen = 40): string {
  const cleaned = input
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, maxLen);
  return cleaned || "recording";
}

export function buildRecordingFileName(
  channelName: string,
  title: string,
  id: string,
  date = new Date()
): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "-",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
  const ch = sanitizeFilePart(channelName, 28);
  const t = sanitizeFilePart(title, 36);
  const shortId = sanitizeFilePart(id, 8);
  return `${stamp}_${ch}_${t}_${shortId}.ts`;
}

export function toPublicRecording(rec: RecordingRecord): PublicRecording {
  return {
    id: rec.id,
    title: rec.title,
    channelName: rec.channelName,
    ...(rec.channelLogo ? { channelLogo: rec.channelLogo } : {}),
    status: rec.status,
    startAt: rec.startAt,
    endAt: rec.endAt,
    createdAt: rec.createdAt,
    durationSec: rec.durationSec,
    fileSizeBytes: rec.fileSizeBytes,
    fileName: rec.fileName,
    ...(rec.error ? { error: rec.error } : {}),
    ...(rec.recurrence ? { recurrence: rec.recurrence } : {}),
    keep: rec.keep === true,
    streamPath: `/api/recordings/${encodeURIComponent(rec.id)}/stream`,
  };
}

export function sortRecordings(list: RecordingRecord[]): RecordingRecord[] {
  const rank = (status: RecordingRecord["status"]): number => {
    if (status === "recording") return 0;
    if (status === "scheduled") return 1;
    return 2;
  };
  return [...list].sort((a, b) => {
    const ra = rank(a.status);
    const rb = rank(b.status);
    if (ra !== rb) return ra - rb;
    if (a.status === "scheduled" && b.status === "scheduled") {
      return Date.parse(a.startAt) - Date.parse(b.startAt);
    }
    return Date.parse(b.createdAt) - Date.parse(a.createdAt);
  });
}

export class RecordingStore {
  public readonly stateDir: string;
  private readonly statePath: string;
  private records = new Map<string, RecordingRecord>();
  private writeQueue: Promise<void> = Promise.resolve();
  private settings: StoredSettings = {};

  constructor(
    public readonly recordingsDir: string,
    stateDir?: string
  ) {
    this.stateDir = path.resolve(stateDir || recordingsDir);
    this.statePath = path.join(this.stateDir, STATE_FILE);
  }

  async init(): Promise<void> {
    try {
      await mkdir(this.stateDir, { recursive: true });
    } catch {
      // If stateDir == recordingsDir and external drive isn't mounted yet, keep running
    }

    let loaded: RecordingRecord[] = [];
    try {
      const raw = await readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      if (Array.isArray(parsed.recordings)) {
        loaded = parsed.recordings.filter((r): r is RecordingRecord => Boolean(r && typeof r.id === "string"));
      }
      if (parsed.settings && typeof parsed.settings === "object") {
        const days = parsed.settings.autoDeleteDays;
        if (isValidAutoDeleteDays(days)) {
          this.settings.autoDeleteDays = days;
        }
      }
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") {
        console.warn("[astro-dvr] Failed to parse state file, starting clean:", err);
      }
    }

    let dirty = false;
    for (const rec of loaded) {
      if (rec.status === "recording") {
        const fp = resolveSafeFilePath(this.recordingsDir, rec.fileName);
        let size = 0;
        if (fp) {
          try {
            const st = await stat(fp);
            size = st.size;
          } catch {
            size = 0;
          }
        }
        rec.fileSizeBytes = size;
        if (size > 0) {
          rec.status = "completed";
          rec.error = "Finalized after server restart";
        } else {
          rec.status = "failed";
          rec.error = "Interrupted by server restart";
        }
        dirty = true;
      }
      this.records.set(rec.id, rec);
    }

    if (dirty) {
      await this.save();
    }
  }

  get(id: string): RecordingRecord | undefined {
    return this.records.get(id);
  }

  list(): RecordingRecord[] {
    return sortRecordings(Array.from(this.records.values()));
  }

  getSettings(): StoredSettings {
    return { ...this.settings };
  }

  async setSettings(patch: StoredSettings): Promise<void> {
    if (patch.autoDeleteDays !== undefined) {
      this.settings.autoDeleteDays = patch.autoDeleteDays;
    }
    await this.save();
  }

  async setKeep(id: string, keep: boolean): Promise<RecordingRecord | undefined> {
    const rec = this.records.get(id);
    if (!rec) return undefined;
    rec.keep = keep;
    await this.save();
    return rec;
  }

  /** Remove finished, unlocked recordings older than cutoffMs. Returns removed records. */
  async removeExpired(cutoffMs: number): Promise<RecordingRecord[]> {
    const removed: RecordingRecord[] = [];
    for (const rec of Array.from(this.records.values())) {
      if (rec.status !== "completed" && rec.status !== "failed") continue;
      if (rec.keep === true) continue;
      const stamp = Date.parse(rec.endAt) || Date.parse(rec.startAt) || Date.parse(rec.createdAt);
      if (!Number.isFinite(stamp) || stamp >= cutoffMs) continue;
      this.records.delete(rec.id);
      removed.push(rec);
    }
    if (removed.length > 0) await this.save();
    return removed;
  }

  async upsert(record: RecordingRecord): Promise<void> {
    this.records.set(record.id, record);
    await this.save();
  }

  async remove(id: string): Promise<RecordingRecord | undefined> {
    const existing = this.records.get(id);
    if (!existing) return undefined;
    this.records.delete(id);
    await this.save();
    return existing;
  }

  async deleteMediaFile(fileName: string): Promise<void> {
    const safePath = resolveSafeFilePath(this.recordingsDir, fileName);
    if (!safePath) return;
    try {
      await unlink(safePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }
  }

  async refreshFileSize(id: string): Promise<number> {
    const rec = this.records.get(id);
    if (!rec) return 0;
    const safePath = resolveSafeFilePath(this.recordingsDir, rec.fileName);
    if (!safePath) return 0;
    try {
      const st = await stat(safePath);
      rec.fileSizeBytes = st.size;
      return st.size;
    } catch {
      return rec.fileSizeBytes;
    }
  }

  async save(): Promise<void> {
    const snapshot: PersistedState = {
      version: 1,
      recordings: Array.from(this.records.values()),
      ...(Object.keys(this.settings).length > 0 ? { settings: { ...this.settings } } : {}),
    };
    const payload = JSON.stringify(snapshot, null, 2);
    const tmpPath = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;

    this.writeQueue = this.writeQueue.then(async () => {
      await mkdir(this.stateDir, { recursive: true });
      await writeFile(tmpPath, payload, "utf8");
      await rename(tmpPath, this.statePath);
    });

    await this.writeQueue;
  }
}
