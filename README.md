# FlipFaces Desktop for Windows 11 (`FlipFaces-Setup.exe`)

Complete, ultra-low-latency Windows 11 desktop application and native Media Foundation Virtual Camera (`FlipFaces Camera`) for **flipfaces.com**.

## Why This Architecture Is Fast & Lag-Free
1. **Zero-Copy Shared Memory Frame Ring (`Local\FlipFacesVirtualCamFrameV1`):**
   - Instead of serializing video frames over slow IPC or local HTTP/WebSockets, the renderer captures `1280x720 @ 30fps` frames via `requestVideoFrameCallback` + `OffscreenCanvas` (`willReadFrequently: true`) and writes directly into a Windows memory-mapped file (`CreateFileMappingW`) read natively by `FlipFacesCamera.dll`.
2. **No Background Throttling:**
   - Chromium background timer throttling and renderer occlusion throttling are explicitly disabled so `FlipFaces Camera` continues streaming at a locked 30 fps even when minimized behind Zoom, Google Meet, WhatsApp Desktop, or TikTok LIVE Studio.
3. **Native Windows 11 `MFCreateVirtualCamera`:**
   - Registers as a true system-wide Media Foundation software camera source (`FlipFaces Camera`) during installation (`regsvr32 /s FlipFacesCamera.dll`). No OBS Virtual Camera bridge required.
4. **Hardened Security:**
   - `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`.
   - `window.flipfacesDesktop` bridge is injected **only** on `https://flipfaces.com`.
   - External Google Sign-In uses a 48-byte cryptographic PKCE verifier kept strictly in main-process RAM (`flipfaces://signed-in?code=...`).

## Prerequisites on Your Windows Build PC
1. **Node.js 20+** (`node -v`)
2. **Visual Studio 2022** (or Build Tools for Visual Studio 2022) with the **"Desktop development with C++"** workload and **Windows 11 SDK (10.0.22000.0 or newer)** installed.

## How to Build the Windows `.exe` Installer
1. Extract `flipfaces-desktop.zip` (e.g., to `C:\Users\aa\flipfaces-desktop`).
2. Open **PowerShell** inside `C:\Users\aa\flipfaces-desktop` and run:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\release.ps1
   ```
3. When finished, your ready-to-distribute files are in `app\dist\`:
   - `FlipFaces-Setup-1.0.0.exe`
   - `FlipFaces-Setup-1.0.0.exe.blockmap`
   - `latest.yml`

## Local Testing Against Laravel Herd (`http://localhost:8000`)
```powershell
cd C:\Users\aa\flipfaces-desktop\app
npm install
$env:FLIPFACES_URL = "http://localhost:8000"
npm start
```

## Deploying the Web Patch (`web-patch/`)
Copy the 4 updated files inside `web-patch/` into your `flipfaces_app/` Laravel project and run `npm run build` so your website recognizes `FlipFacesDesktop/`, `flipfaces://signed-in`, and excludes `FlipFaces Camera` from the Studio webcam picker.
