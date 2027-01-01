# V380 CCTV Streaming Hub & Cloud Playback (Node.js)

A self-hosted, multi-camera **Node.js NVR web dashboard** for **V380 / V380 Pro**, **RTSP**, and **Local USB/Built-in Webcams** — featuring low-latency live HD streaming, Windows-style Vertical Tabs & window controls (`─` / `▢`), drag-and-drop camera reordering, full PTZ & hardware recalibration, spotlight & IR control, GPU thermal/night-vision color filters, live microphone audio with active sound source indicators, real-time Optical Flow & **WebGL2 Full-HD Motion Amplification** (Phase-Based Riesz, Motion Warp & Vibration Map with live seekbar scrubbing and physical displacement calibration), and a floating **V380 24h Cloud Playback & Local Archive Hub** complete with a **Multi-Core Video Movement Analyzer**, **Configurable Hit Boxes / Exclude Masks**, **On-Video Target Lock**, **CapCut-Style Zoomable Smart Seekbar**, **Bulk Local Downloads**, **Bookmarks / `★ Favorites` Playback Tab**, and an **Expanded "Now Playing" Card**.

![Multi-Camera Live Dashboard](docs/screenshots/dashboard-live.png)

---

## Table of Contents
- [Features Overview](#features)
  - [1. Multi-Camera Live Streaming Dashboard & Workspace UX](#1-multi-camera-live-streaming-dashboard--workspace-ux)
  - [2. Broad V380, V380 Pro, RTSP & Local Webcam Compatibility](#2-broad-v380-v380-pro-rtsp--local-webcam-compatibility)
  - [3. PTZ Control, Hardware Presets & Native Recalibration](#3-ptz-control-hardware-presets--native-recalibration)
  - [4. Spotlight, Infrared (IR), GPU Color Filters & Image Tuning](#4-spotlight-infrared-ir-gpu-color-filters--image-tuning)
  - [5. Real-Time Motion Amplification (WebGL2 Full-HD) & Optical Flow](#5-real-time-motion-amplification-webgl2-full-hd--optical-flow)
  - [6. Multi-Core Video Movement Analyzer, Hit Boxes & Target Lock](#6-multi-core-video-movement-analyzer-hit-boxes--target-lock)
  - [7. Floating V380 24h Cloud Playback, CapCut Seekbar, Local Archives & Favorites](#7-floating-v380-24h-cloud-playback-capcut-seekbar-local-archives--favorites)
  - [8. Live Camera Microphone Audio & Active Sound Source Indicators](#8-live-camera-microphone-audio--active-sound-source-indicators)
  - [9. Local-First Privacy & Encrypted Credential Storage](#9-local-first-privacy--encrypted-credential-storage)
- [Screenshots](#screenshots)
- [Prerequisites & Quick Start](#prerequisites)
- [Adding Your V380 Camera](#adding-your-v380-camera)
- [Setting Up V380 24h Cloud Playback](#setting-up-v380-24h-cloud-playback)
- [Keyboard Shortcuts](#keyboard-shortcuts)
- [REST API & WebSocket Summary](#rest-api--websocket-summary)
- [Project Structure](#project-structure)
- [Running Tests](#running-tests)
- [Disclaimer & License](#disclaimer--license)

---

## Features

### 1. Multi-Camera Live Streaming Dashboard & Workspace UX
- **Simultaneous Multi-Camera Grid**: Monitor V380 / V380 Pro, RTSP, and local USB/built-in webcams side-by-side with `Auto`, `1×1`, `2×2`, `3×3`, and **Fullscreen** views.
- **Vertical Tabs Sidebar & Windows-Style Window Controls (`─` / `▢`)**: Enabled by default as a taskbar-style camera list — click `─` to minimize any camera completely out of the grid (keeping streams, mic, and motion detection active in the background), click `▢` (or double-click the titlebar) to maximize a camera window across the workspace while keeping the top bar and Vertical Tabs visible (click `❐` or press `Esc` to restore), click any Vertical Tab to focus (blue window border) or restore a minimized camera back into the grid, and use `▢ Restore All` or the bottom-left fallback dock whenever Vertical Tabs is hidden.
- **Drag-and-Drop Camera Reordering**: Drag camera card headers or Vertical Tabs to reorder your cameras — persisted automatically on the server via `POST /api/cameras/reorder`.
- **Low-CPU HD Streaming (MSE fMP4 + MJPEG Fallback)**: Remuxes camera H.264/HEVC streams via FFmpeg into fragmented MP4 (`fMP4`) streamed over a single multiplexed WebSocket (`/ws`), with automatic fallback to MJPEG when needed and live HD/SD quality switching.
- **External Viewer Endpoints**: Exposes per-camera HTTP multipart MJPEG (`/api/cameras/:id/mjpeg`) and live JPEG snapshots (`/api/cameras/:id/snapshot.jpg`) for VLC, OBS, or Home Assistant.
- **Digital Zoom & Pan on Live Video**: Zoom `1.0×`–`6.0×` (buttons, `+`/`−`, scroll wheel, double-click, or pinch) and drag to pan smoothly across both grid and fullscreen stages without triggering native browser image dragging.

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

### 5. Real-Time Motion Amplification (WebGL2 Full-HD) & Optical Flow
Works in real time on **every live camera stream**, **local webcams**, AND **Cloud / Local Playback videos** — including **while manually scrubbing the seekbar**!

#### Motion Amplification Engine (`SD | HD` + 3 Modes)
Designed to reveal subtle, nearly invisible physical motions — such as leaves fluttering in a faint breeze, mechanical motor/generator vibrations, structural micro-sway, or faint atmospheric shifts — without color clipping or blowing up sensor noise:
- **✨ Phase-Based (Riesz) *(Default)***: Built on the **Fourier Shift Theorem** ($\mathcal{F}\{f(x+\delta(t))\} = F(\omega)e^{i\omega\delta(t)}$). Decomposes luma into a multi-scale **Quaternionic Riesz Pyramid**, isolates local spatial phase shifts ($\Delta \phi_\omega$) with a temporal bandpass filter, converts phase shifts into clean sub-pixel displacement vectors ($\Delta x = \Delta \phi_\omega / \omega$), and applies them directly to the full-resolution source video via a **WebGL2 GPU displacement warp**. Static textures stay razor-sharp while subtle vibrations magnify smoothly without Eulerian brightness blow-up.
- **🌊 Motion Warp**: Computes a dense sub-pixel Lucas–Kanade temporal displacement field and warps the source frame with GPU bilinear resampling.
- **🔬 Vibration Map**: Visualizes micro-vibrations as a glowing cyan → yellow → orange displacement intensity overlay, with a toggleable **🌑 Dark Overlay** button (turn off for a crisp transparent HD overlay directly over the original image).
- **`SD | HD` Resolution Toggle**: Located right beside `Reset | Disable Amplify` — **HD** (default) runs WebGL2 GPU warping at native video resolution for crisp detail, while **SD** runs a lightweight CPU 252p pipeline for low-power devices.
- **Fine-Grained Sliders (Optimized Defaults)**:
  - **Amplification Strength (`1×`–`50×`, default `7×`)**: Multiplies sub-pixel displacement magnitude.
  - **Frequency Speed (`10%`–`95%`, default `45% Med`)**: Tunes the temporal bandpass response from slow swaying motion to rapid vibration.
  - **Noise Gate (`0`–`25`, default `5`)**: Suppresses camera sensor grain and H.264 macroblock shimmer before magnification.
  - **Spatial Smooth (`Low` / `Med` / `High`, default `High`)**: Coherent multi-pixel smoothing of the displacement field.
- **Live Scrubbing Continuity**: On recorded playback, temporal baselines stay active while smoothly scrubbing the seekbar (even when paused!) so you can inspect subtle motions frame-by-frame, resetting cleanly only on large jumps (`> 1.5s`) or clip switches.
- **Real-World Physical Displacement Calibration**: Converts live peak sub-pixel motion into physical units (`µm` / `mm`) using pinhole camera geometry:
  $$\Delta X_{\text{real}} = \Delta x_{\text{pixel}} \cdot \left(\frac{p \cdot D}{f}\right)$$
  with editable sensor pixel pitch `p` (`µm`), camera-to-target distance `D` (`m`), and lens focal length `f` (`mm`).

#### Real-Time Optical Flow & Motion Snapshot Archive
- **Pixel-Grid Optical Flow (`20×11` Lucas–Kanade)**: Draws local pixel-patch motion dots and direction arrows color-coded by velocity, with adjustable sensitivity (`10%–100%`), live directional motion pill (`● MOTION → Right`), and optional Web Audio alert chime.
- **Persistent Snapshot Archive & Zoom/Pan Lightbox**: Automatically captures timestamped JPEG motion snapshots to `data/motion/` (rolling 60-event archive); click any thumbnail to preview with smooth **100%–800% zoom**, **click-and-drag pan**, pinch-to-zoom, keyboard navigation (`←`/`→`, `+`/`−`, `0`, `Esc`), and 1-click download.

### 6. Multi-Core Video Movement Analyzer, Hit Boxes & Target Lock
A dedicated offline/cloud video analysis engine (`src/v380/videoAnalyzer.js` + `src/v380/videoAnalyzerWorker.js`) engineered specifically for V380 surveillance footage to reliably catch **actual movements** — from slow-drifting faint orbs and small flying insects to people and vehicles — while aggressively ignoring V380 H.264 I-frame shimmer, patterned curtain/wall lighting shifts, and static ticking digital timestamps.

- **Dual-Channel 15 fps Detection Engine**:
  - **3-Frame Symmetric Fast-Motion Channel (`symFast`, `0.40s` symmetric lag)**: Catches brief, fast-moving translucent objects (such as orbs or flying insects darting across patterned curtains or shelves right after an I-frame) without triggering on single-step compression shifts.
  - **3-Tap Temporal Median Slow-Drift Channel (`1s / 2s / 3s` median reference)**: Isolates ultra-slow drifting movements cleanly with zero `+1s / +2s / +3s` trailing ghost echoes.
  - **Precision Artifact & False-Positive Rejection**:
    - Pixel-level same-polarity connected components (`320×180`, area-averaged downscaling) with **`r=2` gap bridging** to keep translucent objects whole even when crossed by 1px background texture lines.
    - Coarse `80×45` Huber-clamped local illumination subtraction eliminates uneven wall IR flicker and auto-exposure shifts.
    - Signed `3×3` pre-smoothing cancels alternating-polarity H.264 curtain/text ringing.
    - Time-scaled multi-target tracking with stationary-travel gating prevents sticky wall-lock hijacks.
    - Automatic top-right OSD digital-clock quarantine + spatial segment splitting (separates simultaneous or back-to-back movements in different parts of the room into distinct segments).
- **Multi-Core `worker_threads` Pool (~6× Faster)**: Automatically scales across CPU cores (up to **8 parallel worker threads**, analyzing local clips in ~0.5s effective per clip while capping any cloud TCP downloads at 2 concurrent slots) with batched index saves and live telemetry (`💾 N local · ☁️ N cloud · ⚡ N workers`).
- **`💾 Local Only` Toggle**: Restricts batch analysis (`Analyze Day` / `Analyze All` / `Analyze Selected`) strictly to already-downloaded local MP4 files — zero cloud network traffic and maximum local CPU speed.
- **Continuous Tuning Sliders**:
  - **Detection Sensitivity (`10%–100%`, default `75% Ultra`)**: Slide down for strict clear motion or up for faint slow orbs and tiny insects.
  - **Min Size (`4×4 px – 64×64 px`, default `10×10 px`)**: Exact pixel-dimension filter so you can tune out tiny dust specks while preserving real targets.
- **Configurable ROI Hit Boxes & Exclude Masks (`📐 Hit Boxes`)**:
  - Draw, drag-move, resize, and delete custom **Include Boxes** (detect *only* inside boxes) or **Exclude Masks** (ignore *inside* masks) directly on the video, saved per camera.
  - Includes a 1-click **⏱ Exclude V380 Clock** preset to mask the top-right digital timestamp strip.
  - Hit box overlays and editor toolbar **automatically hide** once you click `✓ Done Editing`, keeping the video clean while the saved masks remain active during analysis.
- **On-Video Target Lock Reticle & Motion Trail (`🎯 Target Lock`)**:
  - Overlays pulsing corner brackets, a centroid marker, a 2-second smooth flight path trail, and a live timestamp pill (`✦ SLOW MOVEMENT` / `✦ MOVEMENT`) directly over detected targets during playback — toggleable anytime via `🎯 Target Lock: On/Off`.
- **Smart Clip Badges & Filtering**: Every analyzed clip is tagged with `✦ Slow Move`, `✦ Movement`, or `— Still` (plus `🔍 Scan` while running) and filterable via `✦ Movement` and `— Still` chips.

### 7. Floating V380 24h Cloud Playback, CapCut Seekbar, Local Archives & Favorites
- **Non-Blocking Floating Window**: Drag by its titlebar, resize from the corner, **minimize (`─`)** to a floating bottom-right taskbar pill, or **maximize (`▢`)** while continuing to monitor live cameras behind it.
- **CapCut-Style Zoomable Smart Video Track Seekbar**:
  - Zoom the clip timeline from **`1.0×` to `24.0×`** using the zoom slider, `−`/`+`, `Fit`, or **`Ctrl + Scroll`** anchored directly under your cursor.
  - **Variable-Speed Scroll Scrubbing**: Scroll the mouse wheel over the track to skim quickly when zoomed out (`Fast Seek`) or scrub smoothly frame-by-frame when zoomed in (`Frame Precision`).
  - Displays a live **movement activity waveform**, clickable violet/rose **detected movement segments**, and **`◀ Move` / `Move ▶`** buttons to jump straight to each movement in the clip.
- **Permanent Local Downloads & Automatic Offline Archive**:
  - Download any individual recording via its per-row **`⬇`** button, or queue background resumable/cancellable bulk downloads with **`⬇ Download Day`** or **`⬇ Download All`** (saved permanently to `data/cloud_downloads/<deviceId>/<YYYY-MM-DD>/`, automatically skipping already-downloaded files).
  - Tracks **`✓ Saved`** and **`👁 Viewed`** status persistently (with `○ Unviewed`, `👁 Viewed`, and `✓ Saved` filter chips plus a player-bar `👁 Viewed` toggle).
  - **Seamless Post-24h & Offline Browsing**: Always merges locally saved dates and clips with live V380 cloud listings — so older recordings that rolled off V380's 24-hour cloud window (`(N saved · local)`), cameras without a cloud plan, or sessions with an expired/unconfigured token still list, play directly from disk, and analyze offline, complete with self-healing disk discovery (`syncDeviceFromDisk`).
- **Bookmarks / Favorites & `★ Favorites` Playback Tab**:
  - Click **`☆`** on any clip row (or **`☆ Favorite`** in the player bar) to bookmark important recordings with persistent storage and real-time WebSocket sync.
  - Dedicated **`★ Favorites (N)`** tab right beside **Continuous** lists all bookmarked clips **across all dates** with date pills, plus a **`This Camera` / `All Cameras`** scope toggle to play favorites from one camera or across all cameras in a single playlist.
- **Expanded "Now Playing" Card & Click-to-Locate**:
  - The currently playing clip expands into a glowing cyan spotlight card with an animated 3-bar **`NOW PLAYING` / `PAUSED`** equalizer pill, larger bright timestamp, live spec chips (date, `💾 Local MP4` / `☁️ Cloud Stream`, size, clip ID, speed, active `⚡ Amp` / `👁 Flow`), movement summary, live `00:04 / 00:18` timecode, and a real-time playback progress bar.
  - Click the **`📍` Now Playing title** beneath the video player to smoothly scroll the list straight back to the playing clip and flash-highlight it.
- **Interactive 24-Hour Timeline & DVR Controls**: Stacked hourly Continuous (blue) vs. Motion/Event (amber) bar chart, playback speeds (`0.5×`–`4×`), **◀ Earlier / Later ▶** stepping, **Auto-Next**, **Jump Time** search, and **1-Click PCAP Token Refresh** (upload a short `.pcap` / `.pcapng` from PCAPdroid).

### 8. Live Camera Microphone Audio & Active Sound Source Indicators
- **Real-Time 8 kHz Audio Monitoring**: Decrypts V380's `0x1a` G.711 A-law audio frames on the server, streams them over WebSocket, and decodes them in-browser using the Web Audio API with per-camera mute toggle, speaker volume slider, and live RMS audio level meter.
- **Multi-Camera Active Sound Source Identification**: Adaptive ambient noise-floor detection highlights whichever camera is actively picking up sound with a clickable top-bar `Sound: <Camera>` badge + live EQ bars (auto-restores & jumps to that camera), glowing green card border, header `SOUND` badge, on-video `🔊 SOUND %` pill, sidebar indicator, and **🎧 Solo Mic** isolation.

### 9. Local-First Privacy & Encrypted Credential Storage
- All camera passwords (`data/cameras.json`) and V380 Cloud access tokens (`data/cloud.json`) are encrypted at rest with **AES-256-GCM** using a locally generated 256-bit key (`data/.secret.key`).
- Plaintext secrets are never returned by REST APIs or sent to the browser, and the entire `data/` directory is excluded from Git via `.gitignore`.

---

## Screenshots

### Multi-Core Video Movement Analyzer, Target Lock, CapCut Smart Seekbar & Expanded "Now Playing" Card
Batch local analysis (`💾 Local Only: On`, `80% Ultra`, `10×10 px`) scanning downloaded clips across parallel worker threads, locking onto a faint moving orb with the **Target Lock reticle & flight trail**, **CapCut-style `4.0×` zoomed seekbar** with `◀ Move / Move ▶` segment navigation, movement badges (`✦ Movement`, `— Still`, `✓ Saved`, `👁 Viewed`), and the **expanded cyan active clip card**:
![Multi-Core Video Movement Analyzer and CapCut Seekbar](docs/screenshots/cloud-video-analyzer.png)

### Configurable Hit Boxes / Exclude Clock Mask & `★ Favorites` Cross-Camera Playback Tab
Left: **`📐 Hit Boxes` edit mode** showing the draggable red hatched **`Ignore 1` (`⏱ Exclude V380 Clock`)** mask over the top-right digital timestamp (auto-hides once you click `✓ Done Editing`). Right: **`★ Favorites (3)` tab** beside **Continuous** in **`All Cameras (3)`** mode listing bookmarked recordings across multiple dates (`2026-12-31`, `2026-12-30`, `2026-12-29`) and cameras:
![Hit Boxes Exclude Clock and Favorites Tab](docs/screenshots/cloud-hitboxes-and-favorites.png)

### Playback Motion Amplification (`✨ Phase-Based Riesz 7× HD`), Optical Flow & Physical Displacement Calibration
Live **WebGL2 HD Motion Amplification** (`SD | HD`, `Phase-Based (Riesz)`, `Motion Warp`, `Vibration Map`, sliders, and pinhole **Peak ΔX** real-world displacement calibration `p`, `D`, `f`) + **Optical Flow** running right on a recorded clip alongside the CapCut zoomable seekbar and the expanded **`NOW PLAYING`** card showing active `⚡ Amp 7×` and `👁 Flow` chips:
![Playback Motion Amplification and Optical Flow](docs/screenshots/cloud-playback-motion-amp.png)

### Floating, Draggable & Minimizable Cloud Playback Window Over Live Cameras
Non-blocking floating Cloud Playback window hovering over the live camera grid and Vertical Tabs sidebar — with **`⬇ Download Day` / `⬇ Download All`**, **`📐 Exclude (1)`** (mask active while hidden), Target Lock, CapCut Seekbar (`3.0×`), and expanded active clip card:
![Floating V380 24h Cloud Playback Window](docs/screenshots/floating-cloud-playback.png)

### Multi-Camera Live Dashboard, Vertical Tabs & Active Sound Source Indicators
Live side-by-side HD streaming with **Vertical Tabs** enabled by default, Windows-style **Minimize (`─`) / Maximize (`▢`)** window buttons, blue active-window focus border, a minimized webcam waiting in the sidebar (`▢ Restore All`), and multi-camera **Active Sound Source** indicators (clickable top-bar `Sound: Backyard Patio` EQ badge, glowing green border, header `SOUND` badge, and on-video `🔊 SOUND` pill):
![Live Multi-Camera Dashboard](docs/screenshots/dashboard-live.png)

### Live WebGL2 Full-HD Motion Amplification (`SD | HD`), Optical Flow & Vibration Map
Left: **✨ Phase-Based (Riesz) `7× HD`** (WebGL2 GPU) + **Flow Grid** optical flow active with the **`SD | HD`** toggle next to `Reset | Disable Amplify`, `7×` default strength, `High` smooth, `5` noise gate, and `45%` speed. Right: **🔬 Vibration Map `7× HD`** with **🌑 Dark Overlay** toggle and live active mic level meter + **🎧 Solo Mic**:
![WebGL2 HD Motion Amplification and Vibration Map](docs/screenshots/motion-amplification-hd.png)

### Windows-Style Maximized Camera Window (Non-Fullscreen)
Click **`▢`** (or double-click the camera titlebar) to maximize any camera across the workspace while keeping the top toolbar, Vertical Tabs sidebar, and floating Cloud Playback window accessible; click **`❐`** or press `Esc` to restore:
![Maximized Camera Window](docs/screenshots/window-maximized.png)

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
- **FFmpeg** installed and available on your system `PATH` (used for H.264/HEVC → fMP4/MJPEG live remuxing, Cloud Playback MP4+AAC remuxing, and 15 fps video analysis frame decoding)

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
| `npm test` | Run all 20 unit & end-to-end streaming, analyzer, download, and playback tests |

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
4. Your V380 Account ID, session token, list server, and playback server are extracted locally, encrypted with AES-256-GCM into `data/cloud.json`, and immediately ready for browsing, bulk downloading, video movement analysis, and MP4 playback.

> **Tip — Permanent Local Archive & Fast Multi-Core Analysis:** Click **⬇ Download Day** or **⬇ Download All** to permanently archive recordings to `data/cloud_downloads/`. Once downloaded, recordings remain playable and browsable even after V380's 24-hour cloud loop deletes them (or if your cloud token expires), and turning on **💾 Local Only** analyzes your entire archive across up to 8 CPU worker threads with zero cloud traffic.

> **Note on Token Expiry:** V380's cloud `access_token` is an account session token issued when you sign into V380 Pro. If you log out or V380 rotates your session, simply capture a fresh 2-second `.pcap` and re-upload it in **Token / PCAP Setup** (no server restart required).

---

## Keyboard & Mouse Shortcuts

### Live Video (Selected Camera or Fullscreen)

| Control | Action |
| --- | --- |
| `↑` `↓` `←` `→` or `W` `A` `S` `D` | Pan & tilt camera (hold to move, release to stop) |
| `Space` | Stop PTZ movement / cruise |
| `H` | Return to saved Home position (Preset #1) |
| `+` / `−` / `0` | Digital zoom in / zoom out / reset (`1.0×`) |
| `Double-Click` / `Drag` | Toggle zoom (`2.5×` ↔ `1.0×`) and pan zoomed video |

### Cloud Playback CapCut Smart Seekbar & List

| Control | Action |
| --- | --- |
| `Scroll Wheel` over track | Variable-speed scrub (fast when zoomed out, smooth frame-level when zoomed in) |
| `Ctrl + Scroll` over track | Zoom timeline track (`1.0×`–`24.0×`) anchored at cursor |
| `Click` / `Drag` on track | Jump or smoothly scrub (keeps Motion Amplification & Optical Flow live!) |
| `Click` `📍` Now Playing title | Smoothly scroll the clip list back to the active playing row |

### Motion Snapshot Lightbox

| Control | Action |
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
| `GET / POST /api/cloud/config` | View sanitized cloud auth status (+ local archive device list) or save manual config |
| `POST /api/cloud/import-pcap` | Upload `.pcap` / `.pcapng` to extract & save encrypted cloud auth |
| `GET /api/cloud/:deviceId/dates` | List merged cloud + locally archived recording dates with saved counts |
| `GET /api/cloud/:deviceId/clips?date=YYYY-MM-DD` | List merged cloud + local clips, 24h timeline, saved/viewed/favorite & analysis status |
| `GET /api/cloud/:deviceId/clips/:clipId/video.mp4` | Stream or download (`?download=1`) local archive or cached H.264+AAC MP4 clip |
| `POST /api/cloud/:deviceId/clips/:clipId/viewed` | Mark or unmark a recording as viewed |
| `POST /api/cloud/:deviceId/clips/:clipId/favorite` | Bookmark or unbookmark a recording (persisted across dates & cameras) |
| `GET /api/cloud/favorites` | List bookmarked clips (optional `?deviceId=...` filter) with live status & analysis metadata |
| `POST /api/cloud/:deviceId/download-all` | Start resumable background bulk download (`scope: "day"` or `"all"`) |
| `GET / POST /api/cloud/downloads/{status,cancel}` | Poll or cancel active bulk download job |
| `POST /api/cloud/:deviceId/analyze` | Start multi-core video movement analysis (`selected`/`day`/`all`, `sensitivity`, `minSize`, `zones`, `localOnly`) |
| `GET /api/cloud/:deviceId/clips/:clipId/analysis` | Fetch detailed movement segments, per-frame target coordinates & heatmap waveform for a clip |
| `GET / POST /api/cloud/analysis/{status,cancel}` | Poll or cancel active video analysis job |
| `WS /ws` | Multiplexed JSON control/status/download/analysis events + binary frames (`1`=init, `2`=segment, `3`=jpeg, `4`=audio) |

---

## Project Structure

```text
├── public/
│   ├── index.html                   # Single-page dashboard, SVG GPU filter LUTs, floating Cloud Playback & modals
│   ├── styles.css                   # Dark-mode responsive layout, CapCut seekbar, Now Playing card & HUD styles
│   └── app.js                       # MSE/MJPEG player, WebGL2 Riesz/Warp/Vibration amp, Optical Flow, Hit Boxes & Cloud UI
├── src/
│   ├── server.js                    # Express v5 REST API + multiplexed WebSocket server
│   ├── cli-discover.js              # CLI UDP LAN scanner
│   ├── storage/
│   │   ├── cameraStore.js           # AES-256-GCM encrypted camera config store (data/cameras.json)
│   │   ├── cloudStore.js            # AES-256-GCM encrypted Cloud auth store + PCAP extractor (data/cloud.json)
│   │   ├── cloudDownloadStore.js    # Permanent MP4 archive, bulk downloader, Viewed/Favorites & disk self-heal
│   │   ├── cloudAnalysisStore.js    # Multi-core worker pool orchestrator & persistent movement analysis cache
│   │   └── motionStore.js           # Rolling 60-event live motion log & JPEG snapshot storage (data/motion/)
│   ├── stream/
│   │   ├── cameraSession.js         # Per-camera V380/RTSP -> FFmpeg fMP4/MJPEG + audio pipeline
│   │   ├── mp4BoxSplitter.js        # ISO BMFF fMP4 box parser & avcC MIME extractor
│   │   └── streamManager.js         # Multi-camera lifecycle & event fan-out manager
│   └── v380/
│       ├── client.js                # V380 TCP 8800 protocol client (v<=30 & encrypted v31/v32 + audio)
│       ├── commands.js              # Verified V380 control opcodes (PTZ, Presets/Recalibrate, Light, IR, Flip, Siren)
│       ├── cloudDispatch.js         # V380 Cloud Relay resolver (dispa1.av380.net:8001)
│       ├── cloudPlayback.js         # V380 24h Cloud list client (hedged pagination) & TCP 443 -> MP4 cache
│       ├── videoAnalyzer.js         # Dual-channel 15 fps slow-drift + fast-orb analyzer, ROI masks & clock quarantine
│       ├── videoAnalyzerWorker.js   # Node worker_threads parallel video analysis worker
│       ├── discovery.js             # Multi-NIC UDP 10008/10009 broadcast discovery
│       └── qrParser.js              # V380^ sticker QR, HSS^ share QR & MV SSID parser
├── test/
│   └── v380.test.js                 # 20 unit & end-to-end streaming, crypto, analyzer, download, archive & favorites tests
├── docs/screenshots/                # Dashboard, Motion Amplification, Video Analyzer, Hit Boxes, Favorites & controls screenshots
├── package.json
└── LICENSE                          # GNU GPL v3.0
```

---

## Running Tests

```bash
npm test
```

The 20-test automated suite spins up mock encrypted V380 cameras, mock V380 Cloud HTTP/TCP servers, synthetic H.264/MP4 test scenes, and a live Express/WebSocket server to verify:
- QR parsing, double-AES password encryption, and v31+ frame/audio decryption
- Multi-camera fMP4 & MJPEG streaming, PTZ/Recalibrate/Light/IR opcodes, G.711 A-law mic streaming, and persistent drag-reordering + Local Webcam sources
- PCAP token extraction, AES-256-GCM cloud credential storage, and Cloud Playback MP4 remuxing + disk caching
- Resumable bulk downloads (`Download Day` / `Download All`), offline/post-24h local archive browsing & self-healing disk discovery, and cross-date/cross-camera Bookmarks & Favorites playback
- Dual-channel Video Analyzer detection of ultra-slow drifting orbs, brief fast-moving translucent orbs across patterned curtains, fragmented orbs (`r=2` gap bridging), ROI Include/Exclude Hit Boxes, Min Size filtering, and rejection of uneven wall flicker & blinking V380 digital clocks

---

## Disclaimer & License

This project is an independent open-source implementation intended for viewing and managing **your own** V380 / RTSP cameras and cloud recordings. It is not affiliated with or endorsed by Macrovideo / V380.

Licensed under the **GNU General Public License v3.0** — see [LICENSE](LICENSE) for details.
