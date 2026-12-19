# Astro DVR

A lightweight personal DVR companion server for **Astro TV** (Apple TV) and **Astro Player** (iPhone).
Run it on your NAS (Synology, QNAP, Unraid, TrueNAS, Raspberry Pi), a Linux/Windows PC, or a Mac to record your own live streams directly to disk with zero CPU transcoding (`ffmpeg -c copy`) and stream recordings back over your LAN.

## Features

- **Zero-transcode recording** via FFmpeg (`-c copy`) with automatic reconnects, including HLS (`.m3u8`) and HTTPS streams
- **One-time and weekly scheduled recordings** persisted to disk (`.astro-dvr-state.json`) — survive restarts and work while Apple TV is asleep
- **HTTP Range streaming** (`206 Partial Content`) for instant scrubbing on Apple TV and iPhone
- **Prebuilt multi-arch Docker image** (`linux/amd64` and `linux/arm64`): `ghcr.io/astromediaplayer/astro-dvr:latest`
- **Optional LAN token authentication** (`ASTRO_DVR_TOKEN`)

## Quick Setup (About 2 Minutes)

### Option A: Docker (Synology, QNAP, Unraid, TrueNAS, Portainer, Linux, Raspberry Pi) — Recommended

The prebuilt image is pulled automatically, so there is nothing to compile.

1. Get the `docker-compose.yml` from this repo (download it, or clone the repo):

```bash
git clone https://github.com/AstroMediaPlayer/astro-dvr.git
cd astro-dvr
```

2. Edit `docker-compose.yml`:
   - Set `TZ=` to your timezone (for example `America/New_York`).
   - Change the left side of `./recordings:/recordings` to your recordings folder.
   - Optional: set `ASTRO_DVR_TOKEN=` to a password if you want to require authentication. Leave it blank for the easiest Apple TV setup.

   Suggested recordings folders:

   | Platform | Example volume line |
   | --- | --- |
   | Synology | `/volume1/video/AstroDVR:/recordings` |
   | QNAP | `/share/CACHEDEV1_DATA/Multimedia/AstroDVR:/recordings` |
   | Unraid | `/mnt/user/media/AstroDVR:/recordings` |
   | TrueNAS | `/mnt/tank/media/AstroDVR:/recordings` |

3. Start the container:

```bash
docker compose up -d
```

4. Verify it's running:

```bash
curl http://<YOUR-NAS-IP>:8787/health
```

You should see `"ok": true`.

**Platform notes**

- **Synology (DSM 7):** Container Manager → **Project** → **Create**, choose the folder that holds `docker-compose.yml`, and use the existing compose file. Or SSH in and run the command above.
- **QNAP:** Container Station → **Applications** → **Create**, paste the contents of `docker-compose.yml`.
- **Unraid:** Install the *Docker Compose Manager* plugin, add a new stack, paste `docker-compose.yml`, then **Compose Up**. Or add a container with repository `ghcr.io/astromediaplayer/astro-dvr:latest`, port `8787`, and a path mapping to `/recordings`.
- **TrueNAS SCALE:** **Apps → Discover Apps → Custom App → Install via YAML** and paste `docker-compose.yml` (replace `./recordings` with an absolute dataset path).
- **Permissions:** the container runs as root, so it can write to the mounted folder. If you run it as another user, make sure that user can write to the recordings folder.
- **Update later:** `docker compose pull && docker compose up -d`.

**Without Docker Compose:**

```bash
docker run -d --name astro-dvr --restart unless-stopped \
  -p 8787:8787 -e TZ=America/New_York \
  -v /path/to/AstroDVR:/recordings \
  ghcr.io/astromediaplayer/astro-dvr:latest
```

**Build from source instead:** in `docker-compose.yml`, comment out `image:` and uncomment `build: .`, then run `docker compose up -d --build`.

### Option B: macOS, Linux, or Windows (Direct — No Docker Needed)

1. Install **Node.js 20+** (or Bun) and **FFmpeg**.
   - macOS: `brew install node ffmpeg`
   - Linux: `sudo apt install nodejs ffmpeg` (or your distro's package manager)
   - Windows: install Node.js from nodejs.org and FFmpeg (for example `winget install Gyan.FFmpeg`), then restart the terminal.
2. Download or clone this repo, then build and start the server pointing at your recordings folder (or external drive):

```bash
npm install
npm run build
RECORDINGS_DIR="$HOME/Movies/AstroDVR" npm start
```

On Windows (PowerShell):

```powershell
npm install
npm run build
$env:RECORDINGS_DIR="D:\AstroDVR"; npm start
```

3. Verify `http://<YOUR-COMPUTER-IP>:8787/health` returns `"ok": true`.

On macOS, if the recordings folder is on an external drive, allow access if macOS asks. The server keeps running and reports a storage warning on `/health` if the drive is not available.

## Connect in Astro TV & Astro Player

1. Open **Settings → DVR Server** in Astro TV (Apple TV) or Astro Player (iPhone).
2. Enter your server URL, e.g. `http://192.168.1.50:8787` (and the token if you set `ASTRO_DVR_TOKEN`).
3. Tap **Test Connection** — you'll see free disk space and recording counts.
4. Your DVR server settings sync automatically between Apple TV and iPhone via iCloud.

## Record & Watch

- **Record now or schedule:** long-press a channel on Apple TV (or open a show in the TV Guide on iPhone) and choose **Record Now** or **Schedule** → **Record Once** / **Record Every Week**.
- **Watch recordings:** open **DVR Recordings** from the Apple TV **Library** sidebar or the iPhone **Home** screen.

## HTTP API

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | Server health, FFmpeg availability, disk free/total bytes, active & scheduled counts |
| `GET` | `/api/recordings` | List recordings sorted by active, upcoming scheduled, and newest |
| `POST` | `/api/recordings/start` | Start an immediate recording |
| `POST` | `/api/recordings/schedule` | Schedule a future recording. Optional `"recurrence": "weekly"` records the same show every week at the same local weekday and time (kept across daylight-saving changes). Deleting or stopping a scheduled weekly recording cancels the series. |
| `POST` | `/api/recordings/:id/stop` | Cleanly finalize an active recording (or cancel a scheduled one) |
| `DELETE` | `/api/recordings/:id` | Stop (if active), remove record, and delete the `.ts` file |
| `GET` | `/api/recordings/:id/stream` | Stream recording (`video/mp2t`) with HTTP `Range` support |

## Environment Variables

- `PORT` (default `8787`)
- `HOST` (default `0.0.0.0`)
- `RECORDINGS_DIR` (default `./recordings`, `/recordings` in Docker)
- `STATE_DIR` (optional; where `.astro-dvr-state.json` is stored, defaults to `RECORDINGS_DIR`. Useful if recordings live on a removable drive.)
- `ASTRO_DVR_TOKEN` (optional; if set, pass `Authorization: Bearer <token>` or `?token=<token>`)
- `FFMPEG_PATH` (default `ffmpeg`)
- `DEFAULT_DURATION_MINUTES` (default `120`)
- `MAX_DURATION_MINUTES` (default `720`)
- `TZ` (timezone used for weekly schedules, e.g. `America/New_York`)
