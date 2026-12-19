import { expect, test } from "bun:test";
import { buildFfmpegArgs, ffmpegEnv, isHlsInput } from "../src/recorder.js";

test("HLS playlist inputs do not get the http reconnect flags", () => {
  for (const url of ["https://example.com/live/u/p/1.m3u8", "https://example.com/a.m3u8?token=x", "http://example.com/a.M3U8"]) {
    const args = buildFfmpegArgs(url, "/tmp/out.ts");
    expect(args.includes("-reconnect")).toBe(false);
    expect(args.includes("-reconnect_streamed")).toBe(false);
  }
  expect(isHlsInput("https://example.com/live/1.m3u8")).toBe(true);
});

test("direct stream inputs keep the reconnect flags", () => {
  const args = buildFfmpegArgs("https://example.com/live/u/p/1.ts", "/tmp/out.ts");
  expect(args.includes("-reconnect")).toBe(true);
  expect(args.includes("-reconnect_streamed")).toBe(true);
  expect(isHlsInput("https://example.com/live/1.ts")).toBe(false);
});

test("ffmpeg env falls back to Linux/NAS CA bundles", () => {
  const only = (p: string) => (c: string) => c === p;
  expect(ffmpegEnv({}, only("/etc/ssl/certs/ca-certificates.crt")).SSL_CERT_FILE).toBe("/etc/ssl/certs/ca-certificates.crt");
  expect(ffmpegEnv({}, () => false).SSL_CERT_FILE).toBeUndefined();
});
