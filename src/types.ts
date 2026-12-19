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
  // Internal fields persisted for scheduled jobs, stripped from API responses
  streamUrl?: string;
  headers?: Record<string, string>;
  prePadSec?: number;
  postPadSec?: number;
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
