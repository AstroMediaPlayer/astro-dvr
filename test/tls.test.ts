import { expect, test } from "bun:test";
import { buildFfmpegArgs, ffmpegEnv, DEFAULT_USER_AGENT } from "../src/recorder.js";

test("https inputs disable TLS verification and use a VLC user agent", () => {
  const args = buildFfmpegArgs("https://example.com/live.ts", "/tmp/out.ts");
  const i = args.indexOf("-i");
  expect(args.indexOf("-tls_verify")).toBeGreaterThan(-1);
  expect(args.indexOf("-tls_verify")).toBeLessThan(i);
  expect(args[args.indexOf("-tls_verify") + 1]).toBe("0");
  expect(args[args.indexOf("-user_agent") + 1]).toBe(DEFAULT_USER_AGENT);
});

test("http inputs get the VLC user agent but no tls_verify; custom UA is kept", () => {
  const http = buildFfmpegArgs("http://example.com/live.ts", "/tmp/out.ts");
  expect(http.includes("-tls_verify")).toBe(false);
  expect(http[http.indexOf("-user_agent") + 1]).toBe(DEFAULT_USER_AGENT);
  const custom = buildFfmpegArgs("https://example.com/live.ts", "/tmp/out.ts", { "User-Agent": "Custom/1" });
  expect(custom.filter((a) => a === "-user_agent").length).toBe(1);
  expect(custom[custom.indexOf("-user_agent") + 1]).toBe("Custom/1");
});

test("ffmpeg env points OpenSSL at the macOS CA bundle unless already set", () => {
  expect(ffmpegEnv({}, () => true).SSL_CERT_FILE).toBe("/etc/ssl/cert.pem");
  expect(ffmpegEnv({ SSL_CERT_FILE: "/custom.pem" }, () => true).SSL_CERT_FILE).toBe("/custom.pem");
  expect(ffmpegEnv({}, () => false).SSL_CERT_FILE).toBeUndefined();
});
