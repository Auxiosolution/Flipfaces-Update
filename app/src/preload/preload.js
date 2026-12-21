const { contextBridge, ipcRenderer } = require('electron');

const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 30;

let captureCanvas = null;
let captureCtx = null;
let captureTimer = null;
let activeSource = null;

function stopCaptureLoop() {
  if (captureTimer) {
    clearInterval(captureTimer);
    captureTimer = null;
  }
  activeSource = null;
  ipcRenderer.send('flipfaces:set-idle');
}

function startCaptureLoop(sourceEl) {
  stopCaptureLoop();
  if (!sourceEl) return;

  activeSource = sourceEl;
  if (!captureCanvas) {
    captureCanvas = document.createElement('canvas');
    captureCanvas.width = WIDTH;
    captureCanvas.height = HEIGHT;
    captureCtx = captureCanvas.getContext('2d', { willReadFrequently: true });
  }

  captureTimer = setInterval(() => {
    if (!activeSource || !captureCtx) return;
    if (!activeSource.isConnected || activeSource.ended) {
      stopCaptureLoop();
      return;
    }

    const srcW = activeSource.videoWidth || activeSource.width || 0;
    const srcH = activeSource.videoHeight || activeSource.height || 0;
    if (srcW === 0 || srcH === 0) return;

    // Center-fit source frame into 1280x720 virtual camera canvas
    captureCtx.fillStyle = '#000000';
    captureCtx.fillRect(0, 0, WIDTH, HEIGHT);

    const scale = Math.min(WIDTH / srcW, HEIGHT / srcH);
    const drawW = Math.round(srcW * scale);
    const drawH = Math.round(srcH * scale);
    const offsetX = Math.round((WIDTH - drawW) / 2);
    const offsetY = Math.round((HEIGHT - drawH) / 2);

    captureCtx.drawImage(activeSource, offsetX, offsetY, drawW, drawH);
    const imageData = captureCtx.getImageData(0, 0, WIDTH, HEIGHT);
    const data = imageData.data;

    // Convert RGBA (Canvas) -> BGRA (Windows Media Foundation RGB32)
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      data[i] = data[i + 2];
      data[i + 2] = r;
    }

    ipcRenderer.send('flipfaces:push-frame', data.buffer);
  }, Math.round(1000 / FPS));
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
