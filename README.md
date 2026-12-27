# V380 CCTV Streaming Hub & Cloud Playback (Node.js)

A self-hosted, multi-camera **Node.js NVR web dashboard** for **V380 / V380 Pro**, **RTSP**, and **Local USB/Built-in Webcams** — featuring low-latency live HD streaming, Windows-style Vertical Tabs & camera minimizing, drag-and-drop camera reordering, full PTZ & hardware recalibration, spotlight & IR control, GPU thermal/night-vision color filters, live microphone audio with active sound source indicators, real-time Optical Flow & **WebGL2 Full-HD Motion Amplification** (Phase-Based Riesz, Motion Warp & Vibration Map), and a floating draggable **V380 24h Cloud Playback** browser & MP4 player.

![Multi-Camera Live Dashboard](docs/screenshots/dashboard-live.png)

---

## Features

### 1. Multi-Camera Live Streaming Dashboard & Workspace UX
- **Simultaneous Multi-Camera Grid**: Monitor V380 / V380 Pro, RTSP, and local USB/built-in webcams side-by-side with `Auto`, `1×1`, `2×2`, `3×3`, and **Fullscreen** views.
- **Vertical Tabs Sidebar & Windows-Style Window Controls (`─` / `▢`)**: Enabled by default as a taskbar-style camera list — click `─` to minimize any camera completely out of the grid (keeping streams, mic, and motion detection active in the background), click `▢` (or double-click the titlebar) to maximize a camera window across the workspace while keeping the top bar and Vertical Tabs visible (click `❐` or press `Esc` to restore), click any Vertical Tab to focus (blue window border) or restore a minimized camera back into the grid, and use `▢ Restore All` or the bottom-left fallback dock whenever Vertical Tabs is hidden.
- **Drag-and-Drop Camera Reordering**: Drag camera card headers or Vertical Tabs to reorder your cameras — persisted automatically on the server via `POST /api/cameras/reorder`.
- **Low-CPU HD Streaming (MSE fMP4 + MJPEG Fallback)**: Remuxes camera H.264 streams via FFmpeg into fragmented MP4 (`fMP4`) streamed over a single multiplexed WebSocket (`/ws`), with automatic fallback to MJPEG when needed and live HD/SD quality switching.
- **External Viewer Endpoints**: Exposes per-camera HTTP multipart MJPEG (`/api/cameras/:id/mjpeg`) and live JPEG snapshots (`/api/cameras/:id/snapshot.jpg`) for VLC, OBS, or Home Assistant.
- **Digital Zoom & Pan on Live Video**: Zoom `1.0×`–`6.0×` (buttons, `+`/`-`, scroll wheel, double-click, or pinch) and drag to pan smoothly across both grid and fullscreen stages.

### 2. Broad V380, V380 Pro, RTSP & Local Webcam Compatibility
- **5 Source Modes**:
  - `V380 Auto (LAN → Cloud Relay)` — tries direct LAN first, falls back seamlessly to V380's Cloud Relay (`dispa1.av380.net:8001`).
  - `V380 LAN Direct (TCP 8800)` — direct local network streaming with zero cloud dependency.
  - `V380 Cloud Relay` — stream remotely using only Device ID + username/password.
  - `RTSP` — connect any generic or RTSP-enabled IP camera.
  - `Local Webcam (USB / Built-in)` — add local browser webcams via `getUserMedia` with device picker, resolution selector (`480p` / `720p` / `1080p`), local snapshots, mic activity monitoring, filters, Optical Flow, and Motion Amplification.
- **Legacy & Modern Encrypted Firmware**: Supports both older unencrypted V380 cameras (`<= v30`) and newer AES-encrypted V380 Pro streams (`v31/v32`, H.264 & H.265/HEVC) with flow-control ACKs and automatic `admin → Device ID` username fallback.
- **QR Code Parser & LAN Auto-Discovery**: Paste a sticker QR (`V380^...`), Share QR (`HSS^...`), AP hotspot name (`MV...`), or bare Device ID to auto-fill camera details, or scan your local network over UDP `10008`/`10009` from the UI or CLI (`npm run discover`).

### 3. PTZ Control, Hardware Presets & Native Recalibration
- **On-Video Translucent PTZ HUD**: Control pan/tilt directly over the video feed (works in both grid view and Fullscreen) with tap-to-nudge and press-and-hold continuous movement plus automatic server-side stop.
- **6 Hardware Presets & Home Position**: Save and recall up to 6 camera hardware preset positions (`0xAB`), with 1-click **⌂ Home** and **★ Set Home** shortcuts.
- **Native Hardware PTZ Recalibrate**: Triggers the camera's built-in motorized self-check & recalibration routine (`0xAB / 0x68`).
- **Extra Camera Controls**: Auto Pan / Auto Tilt cruise, Invert L/R toggle, 180° Image Flip (`0xBE`), and 5-second Alarm Siren (`0xB9`).

### 4. Spotlight, Infrared (IR), GPU Color Filters & Image Tuning
- **Hardware Spotlight Control (`0xC4`)**: Toggle white spotlight **On**, **Auto**, or **Off**.
- **Hardware Infrared & Day/Night Mode (`0xC5`)**: Switch between **IR On (Grayscale Night)**, **IR Off (Full Color)**, and **Auto IR**, plus an instant browser-side Color/Grayscale toggle.
- **9 Real-Time GPU Color Filters**: Normal, **🔥 Ironbow Thermal Heatmap**, **🌈 Jet Thermal**, **🟢 Tactical Night Vision (NVG)**, **⬛ Grayscale**, **⚡ Low-Light Gamma Lift**, **🟠 Warm Amber**, **📐 Edge / Silhouette Detect**, and **🩻 Invert / X-Ray**.
- **Per-Camera Image Sliders**: Real-time **Exposure (`-2.0` to `+2.0 EV`)**, **Brightness**, **Saturation**, and **Contrast** sliders saved automatically per camera in `localStorage`.

### 5. Real-Time Optical Flow, Motion Amplification (WebGL2 Full-HD) & Snapshot Lightbox
- **Pixel-Grid Optical Flow (`20×11` Lucas–Kanade)**: Real-time local pixel-patch motion vectors with direction arrows color-coded by movement speed, adjustable sensitivity (`10%–100%`), red alert indicator, and optional Web Audio alert chime.
- **Real-Time Motion Amplification (Live Streams & Cloud Playback)**: Reveal subtle micro-movements (swaying leaves, motor/generator vibrations) with 3 selectable modes and **`SD | HD`** resolution toggle:
  - **✨ Phase-Based (Riesz)**: Multi-scale quaternionic Riesz pyramid phase extraction (`Δφ / ω`) driving a Full-HD WebGL2 GPU warp — keeping static details razor-sharp while magnifying subtle physical oscillations without color clipping.
  - **🌊 Motion Warp**: Sub-pixel Lucas–Kanade temporal displacement field with Full-HD GPU bilinear warping.
  - **🔬 Vibration Map**: Glowing cyan→yellow→orange displacement heat overlay with a toggleable **🌑 Dark Overlay** (transparent HD overlay when off).
  - **Real-World Displacement Calibration**: Converts sub-pixel shifts into physical units (`µm` / `mm`) using pinhole camera geometry ($\Delta X_{\text{real}} = \Delta x_{\text{pixel}} \cdot \frac{p \cdot D}{f}$) with configurable pixel pitch `p`, distance `D`, and focal length `f`.
- **Persistent Snapshot Archive & Zoom/Pan Lightbox**: Automatically captures timestamped JPEG event snapshots to `data/motion/` (rolling 60-event archive); click any event thumbnail to preview with smooth **100%–800% zoom**, **click-and-drag pan**, pinch-to-zoom, keyboard navigation (`←`/`→`, `+`/`-`, `0`, `Esc`), and 1-click download.

### 6. Live Camera Microphone Audio & Active Sound Source Indicators
- **Real-Time 8 kHz Audio Monitoring**: Decrypts V380's `0x1a` G.711 A-law audio frames on the server, streams them over WebSocket, and decodes them in-browser using the Web Audio API with per-camera mute toggle, speaker volume slider, and live RMS audio level meter.
- **Multi-Camera Active Sound Source Identification**: Adaptive ambient noise-floor detection highlights whichever camera is actively picking up sound with a clickable top-bar `Sound: <Camera>` badge + live EQ bars (auto-restores & jumps to that camera), glowing green card border, header `SOUND` badge, on-video `🔊 SOUND %` pill, sidebar indicator, and **🎧 Solo Mic** isolation.

### 7. Floating V380 24h Cloud Playback Window & Video Player
- **Non-Blocking Floating Window**: Drag by its titlebar, resize from the corner, **minimize (`─`)** to a floating bottom-right taskbar pill, or **maximize (`▢`)** while continuing to monitor and interact with live cameras behind it.
- **Browse V380 Cloud Recordings in Your Browser**: Connect directly to V380's 24h Cloud Playback service — no mobile app required.
- **Interactive 24-Hour Timeline**: Stacked hourly activity bar chart distinguishing **Continuous** (blue) and **Motion / Event** (amber) recordings; click any hour to filter clips immediately.
- **In-Browser HTML5 MP4 Player + Playback FX**: Downloads raw H.264 + G.711 A-law clips over V380's binary TCP `443` playback protocol, remuxes them via FFmpeg into fast-start `H.264 + AAC` `.mp4` files with HTTP Range scrubbing (local 30-clip cache in `data/cloud_cache/`), and supports live **Optical Flow** and **WebGL2 HD/SD Motion Amplification** right on recorded playback clips.
- **DVR-Style Playback Controls**: Playback speeds (`0.5×`, `1×`, `1.5×`, `2×`, `4×`), **◀ Earlier / Later ▶** clip stepping, **Auto-Next** continuous chronological playback, **All / Motion Events / Continuous** filter chips, **Jump Time** search (`HH:MM`), and 1-click **⬇ Download MP4**.
- **1-Click PCAP Token Setup & Refresh**: Upload a short `.pcap` / `.pcapng` capture from PCAPdroid to automatically extract and encrypt your V380 Cloud Account ID, session token, and server endpoints.

### 8. Local-First Privacy & Encrypted Credential Storage
- All camera passwords (`data/cameras.json`) and V380 Cloud access tokens (`data/cloud.json`) are encrypted at rest with **AES-256-GCM** using a locally generated 256-bit key (`data/.secret.key`).
- Plaintext secrets are never returned by REST APIs or sent to the browser, and the entire `data/` directory is excluded from Git via `.gitignore`.

---

## Screenshots

### Multi-Camera Live Dashboard, Vertical Tabs & Active Sound Source Indicators
Live side-by-side HD streaming with **Vertical Tabs** enabled by default, Windows-style **Minimize (`─`) / Maximize (`▢`)** window buttons, blue active-window focus border, a minimized webcam waiting in the sidebar (`▢ Restore All`), and multi-camera **Active Sound Source** indicators (clickable top-bar `Sound: Backyard Patio` EQ badge, glowing green border, header `SOUND` badge, and on-video `🔊 SOUND` pill):
![Live Multi-Camera Dashboard](docs/screenshots/dashboard-live.png)

### Windows-Style Maximized Camera Window (Non-Fullscreen)
Click **`▢`** (or double-click the camera titlebar) to maximize any camera across the workspace while keeping the top toolbar, Vertical Tabs sidebar, and floating Cloud Playback window accessible; click **`❐`** or press `Esc` to restore:
![Maximized Camera Window](docs/screenshots/window-maximized.png)

### WebGL2 Full-HD Motion Amplification (`SD | HD`), Optical Flow & Vibration Map
Left: **✨ Phase-Based (Riesz) `7× HD`** (WebGL2 GPU) + **Flow Grid** optical flow active with the **`SD | HD`** toggle next to `Reset | Disable Amplify`, `7×` default strength, `High` smooth, `5` noise gate, and `45%` speed. Right: **🔬 Vibration Map `7× HD`** with **🌑 Dark Overlay** toggle and live active mic level meter + **🎧 Solo Mic**:
![WebGL2 HD Motion Amplification and Vibration Map](docs/screenshots/motion-amplification-hd.png)

### Floating, Draggable & Minimizable V380 24h Cloud Playback Window (+ Playback FX)
Non-blocking floating window positioned over the live camera grid with minimize (`─`) / maximize (`▢`) / resize controls, interactive 24-hour Continuous vs. Motion timeline, clip list, speed controls (`0.5×–4×`), Auto-Next, and built-in **Playback Optical Flow & HD/SD Motion Amplification**:
![Floating V380 24h Cloud Playback Window](docs/screenshots/floating-cloud-playback.png)

### Local USB / Built-in Webcam Source
Add local browser webcams alongside IP cameras with device detection, resolution picker (`480p` / `720p` / `1080p`), snapshots, filters, Optical Flow, and Motion Amplification:
![Add Local Webcam Camera Source](docs/screenshots/add-webcam-source.png)

### GPU Color Filters (Thermal Heatmap & Night Vision), Image Sliders & Light / IR Controls
Left: **🔥 Thermal Heatmap** active with **Filters & Image** sliders (`Exposure`, `Brightness`, `Saturation`, `Contrast`). Right: **🟢 Night Vision** active with hardware **Spotlight (`0xC4`)** and **Infrared (`0xC5`)** controls:
![Color Filters, Image Sliders, Spotlight and IR Controls](docs/screenshots/controls-filters-light-ir.png)

### Motion Events Log & Zoom/Pan Snapshot Lightbox
Persistent motion snapshot gallery with timestamps and motion scores — click any capture to inspect in the full-screen zoom-and-pan lightbox (`100%–800%`):
![Motion Events Log](docs/screenshots/motion-events-log.png)
![Enlarged Snapshot Lightbox Zoom and Pan](docs/screenshots/motion-lightbox-zoom.png)

### Quick Add V380 Camera (QR Parser & Multi-Protocol Setup)
Paste a `V380^...` or `HSS^...` QR string to auto-fill Device ID & model, choose LAN / Auto / Cloud Relay / RTSP / Local Webcam, and save encrypted credentials:
![Add CCTV Camera Modal](docs/screenshots/add-camera-modal.png)

---

## Prerequisites

- **Node.js** `v18+` (tested on Node `v20+` / `v26`)
- **FFmpeg** installed and available on your system `PATH` (used for H.264/HEVC → fMP4/MJPEG live remuxing and Cloud Playback MP4+AAC remuxing)

---

## Quick Start

```bash
git clone https://github.com/jaysonragasa/v380_cctv_streaming_cloudplayback.git
cd v380_cctv_streaming_cloudplayback
npm install
npm start
```

Open **http://127.0.0.1:3000** in your browser.

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP & WebSocket server port |
| `HOST` | `127.0.0.1` | Bind address (set `0.0.0.0` to view from other devices on your LAN) |

### NPM Scripts

| Command | Description |
| --- | --- |
| `npm start` | Start the web dashboard and CCTV streaming server |
| `npm run dev` | Start with Node's `--watch` auto-reload during development |
| `npm run discover` | Scan your local network (UDP `10008`/`10009`) for V380 cameras via CLI |
| `npm test` | Run all unit & end-to-end streaming / cloud playback tests |

---

## Adding Your V380 Camera

1. Make sure your camera is connected to your router's Wi-Fi (or connect your PC directly to the camera's `MV...` AP hotspot for direct LAN access).
2. Click **Scan LAN** to auto-detect V380 cameras on your network, or click **+ Add CCTV** and paste your camera's QR code (`V380^...`, `HSS^...`, or Device ID).
3. Enter your camera's **Username** (`admin` or your numeric Device ID for newer V380 Pro firmware — the client also automatically retries with Device ID if `admin` is rejected) and **Password**.
4. Click **Add & Stream**.

---

## Setting Up V380 24h Cloud Playback

If you have an active V380 Cloud Storage / 24h Playback subscription:

1. Install **PCAPdroid** (no root required) on the phone running the **V380 Pro** app.
2. Start a capture targeting **V380 Pro**, open your camera in V380 Pro, tap **Replay → Cloud**, and tap any cloud clip for 2–3 seconds, then stop and save the `.pcap` file.
3. In the dashboard, click **☁️ Cloud Playback → Token / PCAP Setup**, choose your `.pcap` file, and click **Import PCAP**.
4. Your V380 Account ID, session token, list server, and playback server are extracted locally, encrypted with AES-256-GCM into `data/cloud.json`, and immediately ready for browsing and MP4 playback.

> **Note on Token Expiry:** V380's cloud `access_token` is an account session token issued when you sign into V380 Pro. If you log out or V380 rotates your session, simply capture a fresh 2-second `.pcap` and re-upload it in **Token / PCAP Setup** (no server restart required).

---

## Keyboard Shortcuts

### Live Video (Selected Camera or Fullscreen)

| Key | Action |
| --- | --- |
| `↑` `↓` `←` `→` or `W` `A` `S` `D` | Pan & tilt camera (hold to move, release to stop) |
| `Space` | Stop PTZ movement / cruise |
| `H` | Return to saved Home position (Preset #1) |
| `+` / `−` / `0` | Digital zoom in / zoom out / reset (`1.0×`) |
| `Double-Click` / `Drag` | Toggle zoom (`2.5×` ↔ `1.0×`) and pan zoomed video |

### Motion Snapshot Lightbox

| Key | Action |
| --- | --- |
| `←` / `→` | Previous / Next motion snapshot |
| `+` / `−` / `0` or `Scroll` | Zoom in / zoom out (`100%–800%`) / Fit to screen |
| `Drag` | Pan zoomed snapshot |
| `Esc` | Close lightbox/active modal, or restore a maximized camera window |

---

## REST API & WebSocket Summary

| Endpoint | Description |
| --- | --- |
| `GET /api/health` | Server uptime, FFmpeg status, camera & live stream counts |
| `GET /api/discover` | UDP LAN scan (`10008`/`10009`) for V380 cameras |
| `POST /api/qr/parse` | Parse `V380^`, `HSS^`, `MV...`, or numeric Device ID |
| `GET / POST /api/cameras` | List cameras (sanitized) or add a new camera |
| `POST /api/cameras/reorder` | Persist custom drag-and-drop camera display order |
| `PATCH / DELETE /api/cameras/:id` | Update camera settings or remove a camera |
| `POST /api/cameras/:id/{start,stop,restart}` | Control camera streaming session |
| `POST /api/cameras/:id/control` | Send V380 commands (`ptz_*`, `light_*`, `image_*`, `siren_*`) |
| `POST /api/cameras/:id/mic` | Enable or disable live G.711 A-law microphone streaming |
| `GET /api/cameras/:id/snapshot.jpg` | Live JPEG frame snapshot |
| `GET /api/cameras/:id/mjpeg` | Multipart MJPEG stream for external clients (VLC / Home Assistant) |
| `GET / DELETE /api/motion/events` | List or clear recorded motion events |
| `GET /api/motion/events/:eventId/image.jpg` | Serve saved motion snapshot JPEG |
| `GET / POST /api/cloud/config` | View sanitized cloud auth status or save manual config |
| `POST /api/cloud/import-pcap` | Upload `.pcap` / `.pcapng` to extract & save encrypted cloud auth |
| `GET /api/cloud/:deviceId/dates` | List available cloud recording dates |
| `GET /api/cloud/:deviceId/clips?date=YYYY-MM-DD` | List all clips & 24-hour timeline summary for a date |
| `GET /api/cloud/:deviceId/clips/:clipId/video.mp4` | Stream or download (`?download=1`) cached H.264+AAC MP4 clip |
| `WS /ws` | Multiplexed JSON control/status + binary frames (`1`=init, `2`=segment, `3`=jpeg, `4`=audio) |

---

## Project Structure

```text
├── public/
│   ├── index.html             # Single-page dashboard, SVG GPU filter LUTs, modals & lightbox
│   ├── styles.css             # Dark-mode responsive layout, timeline, player & HUD styles
│   └── app.js                 # MSE/MJPEG player, Web Audio A-law decoder, motion detector, PTZ & Cloud UI
├── src/
│   ├── server.js              # Express v5 REST API + multiplexed WebSocket server
│   ├── cli-discover.js        # CLI UDP LAN scanner
│   ├── storage/
│   │   ├── cameraStore.js     # AES-256-GCM encrypted camera config store (data/cameras.json)
│   │   ├── cloudStore.js      # AES-256-GCM encrypted Cloud auth store + PCAP extractor (data/cloud.json)
│   │   └── motionStore.js     # Rolling 60-event motion log & JPEG snapshot storage (data/motion/)
│   ├── stream/
│   │   ├── cameraSession.js   # Per-camera V380/RTSP -> FFmpeg fMP4/MJPEG + audio pipeline
│   │   ├── mp4BoxSplitter.js  # ISO BMFF fMP4 box parser & avcC MIME extractor
│   │   └── streamManager.js   # Multi-camera lifecycle & event fan-out manager
│   └── v380/
│       ├── client.js          # V380 TCP 8800 protocol client (v<=30 & encrypted v31/v32 + audio)
│       ├── commands.js        # Verified V380 control opcodes (PTZ, Presets/Recalibrate, Light, IR, Flip, Siren)
│       ├── cloudDispatch.js   # V380 Cloud Relay resolver (dispa1.av380.net:8001)
│       ├── cloudPlayback.js   # V380 24h Cloud list client (hedged pagination) & TCP 443 -> MP4 cache
│       ├── discovery.js       # Multi-NIC UDP 10008/10009 broadcast discovery
│       └── qrParser.js        # V380^ sticker QR, HSS^ share QR & MV SSID parser
├── test/
│   └── v380.test.js           # Unit & end-to-end streaming, crypto, PTZ, audio & cloud playback tests
├── docs/screenshots/          # Dashboard, controls, motion & cloud playback screenshots
├── package.json
└── LICENSE                    # GNU GPL v3.0
```

---

## Running Tests

```bash
npm test
```

The test suite spins up mock encrypted V380 cameras, mock V380 Cloud HTTP/TCP servers, and a live Express/WebSocket server to verify QR parsing, AES crypto, multi-camera fMP4 & MJPEG streaming, PTZ/Recalibrate/Light/IR opcodes, G.711 A-law mic streaming, motion snapshot persistence, PCAP token extraction, and Cloud Playback MP4 remuxing + disk caching.

---

## Disclaimer & License

This project is an independent open-source implementation intended for viewing and managing **your own** V380 / RTSP cameras and cloud recordings. It is not affiliated with or endorsed by Macrovideo / V380.

Licensed under the **GNU General Public License v3.0** — see [LICENSE](LICENSE) for details.
