# Astro DVR

A lightweight personal DVR companion server for **Astro TV** (Apple TV) and **Astro Player** (iPhone).  
Run it on your NAS (Synology, Unraid, TrueNAS, Linux, Raspberry Pi) or Mac to record your own live streams directly to disk with zero CPU transcoding (`ffmpeg -c copy`) and stream recordings back over your LAN.

## Features

- **Zero-transcode MPEG-TS recording** via FFmpeg (`-c copy -f mpegts`) with automatic reconnects
- **Scheduled recordings** persisted to disk (`/recordings/.astro-dvr-state.json`) — survives restarts and works while Apple TV is asleep
- **HTTP Range streaming** (`206 Partial Content`) for instant scrubbing on Apple TV and iPhone
- **Multi-arch ready** (`linux/amd64`, `linux/arm64`, and macOS Apple Silicon / Intel)
- **Optional LAN token authentication** (`ASTRO_DVR_TOKEN`)

## Quick Setup (2 Minutes)

### Option A: Docker Compose (Synology, Unraid, TrueNAS, Portainer, Linux, Raspberry Pi)

1. Copy this folder to your NAS (or clone the repo).
2. Edit `docker-compose.yml` to point `./recordings:/recordings` to your preferred NAS share (e.g. `/volume1/video/AstroDVR:/recordings`) and set your `TZ`.
3. Start the container:

```bash
docker compose up -d --build
```

4. Verify it's running:

```bash
curl http://<YOUR-NAS-IP>:8787/health
```

### Option B: macOS (Direct — No Docker Needed)

1. Install Node.js 20+ (or Bun) and FFmpeg (`brew install ffmpeg`).
2. Build and run:

```bash
npm run build
RECORDINGS_DIR="$HOME/Movies/AstroDVR" node dist/index.js
```

## Connect in Astro TV & Astro Player

1. Open **Settings → DVR Server** in Astro TV (Apple TV) or Astro Player (iPhone).
2. Enter your server URL, e.g. `http://192.168.1.50:8787` (and optional token if you set `ASTRO_DVR_TOKEN`).
3. Tap **Test Connection** — you'll see free disk space and recording counts.
4. Your DVR server settings sync automatically between Apple TV and iPhone via iCloud.

## HTTP API

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | Server health, FFmpeg availability, disk free/total bytes, active & scheduled counts |
| `GET` | `/api/recordings` | List recordings sorted by active, upcoming scheduled, and newest |
| `POST` | `/api/recordings/start` | Start an immediate recording |
| `POST` | `/api/recordings/schedule` | Schedule a future recording |
  - Optional `"recurrence": "weekly"` records the same show every week at the same local weekday and time (kept across daylight-saving changes). When a weekly recording starts, next week's occurrence is scheduled automatically and saved with the state. Deleting (`DELETE /api/recordings/:id`) or stopping a scheduled weekly recording cancels the series. Recordings carry `recurrence`.
| `POST` | `/api/recordings/:id/stop` | Cleanly finalize an active recording (or cancel a scheduled one) |
| `DELETE` | `/api/recordings/:id` | Stop (if active), remove record, and delete the `.ts` file |
| `GET` | `/api/recordings/:id/stream` | Stream recording (`video/mp2t`) with HTTP `Range` support |

## Environment Variables

- `PORT` (default `8787`)
- `HOST` (default `0.0.0.0`)
- `RECORDINGS_DIR` (default `./recordings`, `/recordings` in Docker)
- `ASTRO_DVR_TOKEN` (optional; if set, pass `Authorization: Bearer <token>` or `?token=<token>`)
- `FFMPEG_PATH` (default `ffmpeg`)
- `DEFAULT_DURATION_MINUTES` (default `120`)
