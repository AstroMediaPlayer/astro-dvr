export type RecordingRecurrence = "none" | "weekly";

export type RecordingStatus =
  | "scheduled"
  | "recording"
  | "completed"
  | "failed"
  | "canceled";

export interface RecordingRecord {
  id: string;
  title: string;
  channelName: string;
  channelLogo?: string;
  status: RecordingStatus;
  startAt: string; // ISO-8601
  endAt: string; // ISO-8601
  createdAt: string; // ISO-8601
  durationSec: number;
  fileSizeBytes: number;
  fileName: string;
  error?: string;
  recurrence?: RecordingRecurrence;
  // Internal fields persisted for scheduled jobs, stripped from API responses
  streamUrl?: string;
  headers?: Record<string, string>;
  prePadSec?: number;
  postPadSec?: number;
  /** Planned start (before the actual start overwrote startAt), used to compute the next weekly occurrence. */
  scheduledStartAt?: string;
}

export interface PublicRecording {
  id: string;
  title: string;
  channelName: string;
  channelLogo?: string;
  status: RecordingStatus;
  startAt: string;
  endAt: string;
  createdAt: string;
  durationSec: number;
  fileSizeBytes: number;
  fileName: string;
  error?: string;
  streamPath: string;
  recurrence?: RecordingRecurrence;
}

export interface StartRecordingInput {
  streamUrl: string;
  title: string;
  channelName: string;
  channelLogo?: string;
  durationMinutes?: number;
  endAt?: string;
  headers?: Record<string, string>;
}

export interface ScheduleRecordingInput {
  streamUrl: string;
  title: string;
  channelName: string;
  channelLogo?: string;
  startAt: string;
  endAt: string;
  prePadSec?: number;
  postPadSec?: number;
  headers?: Record<string, string>;
  recurrence?: RecordingRecurrence;
}

export interface DvrConfig {
  host: string;
  port: number;
  recordingsDir: string;
  stateDir?: string;
  token: string;
  ffmpegPath: string;
  defaultDurationMinutes: number;
  maxDurationMinutes: number;
  schedulerIntervalMs: number;
}
