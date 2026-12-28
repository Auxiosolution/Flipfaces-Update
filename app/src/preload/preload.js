const { contextBridge, ipcRenderer } = require('electron');

const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 30;

let captureCanvas = null;
let captureCtx = null;
let captureTimer = null;
let captureRvfcId = null;
let activeSource = null;
let lastPushMs = 0;
const FRAME_INTERVAL_MS = Math.floor(1000 / FPS);

function stopCaptureLoop() {
  if (captureTimer) {
    clearInterval(captureTimer);
    captureTimer = null;
  }
  if (captureRvfcId !== null && activeSource && typeof activeSource.cancelVideoFrameCallback === 'function') {
    try {
      activeSource.cancelVideoFrameCallback(captureRvfcId);
    } catch {
      // Ignore if element was already torn down
    }
    captureRvfcId = null;
  }
  activeSource = null;
  lastPushMs = 0;
  ipcRenderer.send('flipfaces:set-idle');
}

function captureAndPushFrame() {
  if (!activeSource || !captureCtx) return false;
  if (!activeSource.isConnected || activeSource.ended) {
    stopCaptureLoop();
    return false;
  }

  const now = performance.now();
  if (now - lastPushMs < FRAME_INTERVAL_MS - 2) return true;

  const srcW = activeSource.videoWidth || activeSource.width || 0;
  const srcH = activeSource.videoHeight || activeSource.height || 0;
  if (srcW === 0 || srcH === 0) return true;

  lastPushMs = now;

  // Center-fit source frame into 1280x720 virtual camera canvas
  const scale = Math.min(WIDTH / srcW, HEIGHT / srcH);
  const drawW = Math.round(srcW * scale);
  const drawH = Math.round(srcH * scale);
  const offsetX = Math.round((WIDTH - drawW) / 2);
  const offsetY = Math.round((HEIGHT - drawH) / 2);

  if (offsetX > 0 || offsetY > 0) {
    captureCtx.fillStyle = '#000000';
    captureCtx.fillRect(0, 0, WIDTH, HEIGHT);
  }

  captureCtx.drawImage(activeSource, offsetX, offsetY, drawW, drawH);
  const imageData = captureCtx.getImageData(0, 0, WIDTH, HEIGHT);
  const pixels = new Uint32Array(imageData.data.buffer);

  // Convert RGBA (Canvas) -> BGRA (Windows Media Foundation RGB32) 32 bits at a time
  for (let i = 0; i < pixels.length; i++) {
    const px = pixels[i];
    pixels[i] = (px & 0xFF00FF00) | ((px & 0x000000FF) << 16) | ((px >>> 16) & 0x000000FF);
  }

  ipcRenderer.send('flipfaces:push-frame', imageData.data);
  return true;
}

function startCaptureLoop(sourceEl) {
  stopCaptureLoop();
  if (!sourceEl) return;

  activeSource = sourceEl;
  if (!captureCanvas) {
    captureCanvas = document.createElement('canvas');
    captureCanvas.width = WIDTH;
    captureCanvas.height = HEIGHT;
    captureCtx = captureCanvas.getContext('2d', { willReadFrequently: true, alpha: false });
  }

  if (typeof sourceEl.requestVideoFrameCallback === 'function') {
    const onFrame = () => {
      if (activeSource !== sourceEl) return;
      if (!captureAndPushFrame()) return;
      captureRvfcId = sourceEl.requestVideoFrameCallback(onFrame);
    };
    captureRvfcId = sourceEl.requestVideoFrameCallback(onFrame);
  } else {
    captureTimer = setInterval(captureAndPushFrame, FRAME_INTERVAL_MS);
  }
}

if (window.location.protocol === 'http:' || window.location.protocol === 'https:') {
  const desktopBridge = {
    isDesktop: true,
    setOutput: (videoOrCanvasElement) => {
      if (!videoOrCanvasElement) {
        stopCaptureLoop();
        return;
      }
      startCaptureLoop(videoOrCanvasElement);
    },
    startBrowserSignIn: () => ipcRenderer.invoke('flipfaces:start-browser-signin'),
    onAuthCallback: (callback) => {
      if (typeof callback !== 'function') return;
      ipcRenderer.removeAllListeners('flipfaces:auth-callback');
      ipcRenderer.on('flipfaces:auth-callback', (_event, payload) => callback(payload));
    },
    getInfo: () => ipcRenderer.invoke('flipfaces:info'),
  };

  contextBridge.exposeInMainWorld('flipfacesDesktop', desktopBridge);
  contextBridge.exposeInMainWorld('zaraDesktop', desktopBridge);

  window.addEventListener('DOMContentLoaded', () => {
    document.documentElement.classList.add('ff-desktop-app');
  });
}
