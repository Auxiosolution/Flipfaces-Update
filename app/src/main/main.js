const { app, BrowserWindow, ipcMain, shell, Tray, Menu, nativeImage, dialog, session, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const koffi = require('koffi');
const { autoUpdater } = require('electron-updater');
const { VirtualCamSharedMemory, WIDTH, HEIGHT, PAYLOAD_SIZE } = require('./shm-bridge');

const APP_ORIGIN = (!app.isPackaged && process.env.FLIPFACES_URL)
  ? process.env.FLIPFACES_URL.replace(/\/+$/, '')
  : 'https://flipfaces.com';

const ALLOWED_ORIGIN = new URL(APP_ORIGIN).origin;
const PROTOCOL = 'flipfaces';

let mainWindow = null;
let tray = null;
let isQuitting = false;
let pendingVerifier = null;
const shm = new VirtualCamSharedMemory();

// ---------------------------------------------------------------------------
// 0. Windows 11 Virtual Camera Native Bridge (FlipFacesCamera.dll via koffi)
// ---------------------------------------------------------------------------
let startVirtualCameraFn = null;
let stopVirtualCameraFn = null;

function initVirtualCameraDriver() {
  if (process.platform !== 'win32' || startVirtualCameraFn) return;
  try {
    const dllPath = app.isPackaged
      ? path.join(process.resourcesPath, 'virtual-camera', 'FlipFacesCamera.dll')
      : path.join(__dirname, '../../../virtual-camera/build/Release/FlipFacesCamera.dll');

    const vcamLib = koffi.load(dllPath);
    startVirtualCameraFn = vcamLib.func('int32_t __stdcall FlipFaces_StartVirtualCamera()');
    stopVirtualCameraFn = vcamLib.func('int32_t __stdcall FlipFaces_StopVirtualCamera()');

    const hr = startVirtualCameraFn();
    if (hr < 0) {
      console.error('[FlipFaces VCam] Start failed HRESULT: 0x' + (hr >>> 0).toString(16));
    } else {
      console.log('[FlipFaces VCam] Start HRESULT: 0x' + (hr >>> 0).toString(16));
    }
  } catch (err) {
    console.error('[FlipFaces VCam] Failed to load/start virtual camera DLL:', err.message);
  }
}

function stopVirtualCameraDriver() {
  if (!stopVirtualCameraFn) return;
  try {
    stopVirtualCameraFn();
  } catch (err) {
    console.warn('[FlipFaces VCam] Stop warning:', err.message);
  }
}

// ---------------------------------------------------------------------------
// 1. Single-Instance Lock & Deep-Link Protocol (flipfaces://signed-in?code=...)
// ---------------------------------------------------------------------------
if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
  }
} else {
  app.setAsDefaultProtocolClient(PROTOCOL);
}

const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
  process.exit(0);
}

function extractProtocolUrl(argv) {
  return argv.find((arg) => typeof arg === 'string' && arg.startsWith(`${PROTOCOL}://`)) || null;
}

async function handleProtocolUrl(rawUrl) {
  if (!rawUrl || !mainWindow) return;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== `${PROTOCOL}:`) return;

    if (parsed.hostname === 'signed-in' || parsed.pathname === '/signed-in') {
      const code = parsed.searchParams.get('code');
      if (code && pendingVerifier) {
        const verifier = pendingVerifier;
        pendingVerifier = null;
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        mainWindow.webContents.send('flipfaces:auth-callback', { code, verifier });
      }
    }
  } catch (err) {
    console.warn('[FlipFaces] Invalid protocol URL:', err.message);
  }
}

app.on('second-instance', (_event, commandLine) => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  const url = extractProtocolUrl(commandLine);
  if (url) handleProtocolUrl(url);
});

// ---------------------------------------------------------------------------
// 2. Windows 11 Build Gate (Build >= 22000 required for MFCreateVirtualCamera)
// ---------------------------------------------------------------------------
function getWindowsBuild() {
  if (process.platform !== 'win32') return 22631;
  const parts = os.release().split('.');
  return parseInt(parts[2] || '0', 10);
}

function isWindows11OrNewer() {
  return process.platform !== 'win32' || getWindowsBuild() >= 22000;
}

async function reportNeedsWindows11(build) {
  try {
    await fetch(`${APP_ORIGIN}/desktop/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'User-Agent': `FlipFacesDesktop/${app.getVersion()}`,
      },
      body: JSON.stringify({
        event: 'needs_windows_11',
        windows_build: build,
        app_version: app.getVersion(),
      }),
    });
  } catch {
    // Non-blocking telemetry
  }
}

// ---------------------------------------------------------------------------
// 3. Navigation & Popup Security Classification
// ---------------------------------------------------------------------------
function isOwnOrigin(targetUrl) {
  if (!targetUrl) return false;
  try {
    return new URL(targetUrl).origin === ALLOWED_ORIGIN;
  } catch {
    return false;
  }
}

function openSafeExternal(targetUrl) {
  if (!targetUrl) return;
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      shell.openExternal(parsed.toString()).catch(() => {});
    }
  } catch {
    // Ignore malformed URLs
  }
}

function loadAppIcon() {
  const buildDir = path.join(__dirname, '../../build');
  const candidates = ['icon.png', 'icon.ico', 'icon.svg'];
  for (const name of candidates) {
    const fullPath = path.join(buildDir, name);
    if (!fs.existsSync(fullPath)) continue;
    const img = nativeImage.createFromPath(fullPath);
    if (!img.isEmpty()) return img;
  }
  return nativeImage.createEmpty();
}

function isInternalAppUrl(targetUrl) {
  try {
    const u = new URL(targetUrl);
    if (u.origin !== ALLOWED_ORIGIN) return false;
    if (u.pathname.startsWith('/desktop/sign-in')) return false;
    return true;
  } catch {
    return false;
  }
}

function isAllowedPaymentPopup(targetUrl, openerUrl) {
  try {
    const target = new URL(targetUrl);
    const opener = new URL(openerUrl || APP_ORIGIN);
    const onWalletOrPaystack =
      (opener.origin === ALLOWED_ORIGIN && opener.pathname.startsWith('/wallet')) ||
      opener.hostname.endsWith('paystack.com') ||
      opener.hostname.endsWith('paystack.co');

    if (!onWalletOrPaystack) return false;
    return (
      target.hostname.endsWith('paystack.com') ||
      target.hostname.endsWith('paystack.co') ||
      (target.origin === ALLOWED_ORIGIN && target.pathname.startsWith('/wallet'))
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 4. Performance Flags for Ultra-Low-Latency WebRTC & Canvas Frame Capture
// ---------------------------------------------------------------------------
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('webrtc-max-cpu-consumption-percentage', '100');

// ---------------------------------------------------------------------------
// 5. Window Creation & Hardening
// ---------------------------------------------------------------------------
function createMainWindow() {
  const winBuild = getWindowsBuild();
  const supportedOs = isWindows11OrNewer();
  const appIcon = loadAppIcon();
  const { width: screenW, height: screenH } = screen.getPrimaryDisplay().workAreaSize;

  mainWindow = new BrowserWindow({
    width: screenW,
    height: screenH,
    minWidth: 768,
    minHeight: 540,
    title: 'FlipFaces',
    backgroundColor: '#0f172a',
    show: false,
    autoHideMenuBar: true,
    icon: appIcon,
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  const baseUA = mainWindow.webContents.getUserAgent();
  mainWindow.webContents.setUserAgent(`${baseUA} FlipFacesDesktop/${app.getVersion()}`);

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const isOwn = isOwnOrigin(webContents.getURL());
    if (isOwn && (permission === 'media' || permission === 'clipboard-sanitized-write')) {
      return callback(true);
    }
    return callback(false);
  });

  session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    if (isOwnOrigin(requestingOrigin) && permission === 'media') {
      return true;
    }
    return false;
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!supportedOs || !isInternalAppUrl(url)) {
      event.preventDefault();
      openSafeExternal(url);
    }
  });

  mainWindow.webContents.on('did-start-navigation', (event) => {
    if (event.isMainFrame) {
      shm.setIdle();
    }
  });

  mainWindow.webContents.on('render-process-gone', () => {
    shm.setIdle();
  });

  mainWindow.webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && event.url && !event.url.startsWith('about:')) {
      try {
        const u = new URL(event.url);
        if (u.origin !== ALLOWED_ORIGIN && u.hostname !== 'brevo.com' && !u.hostname.endsWith('.brevo.com')) {
          event.preventDefault();
          openSafeExternal(event.url);
        }
      } catch {
        event.preventDefault();
      }
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const openerUrl = mainWindow.webContents.getURL();
    if (supportedOs && isAllowedPaymentPopup(url, openerUrl)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 720,
          autoHideMenuBar: true,
          parent: mainWindow,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    if (url && url !== 'about:blank') {
      openSafeExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.webContents.setZoomFactor(1.0);
    mainWindow.maximize();
    mainWindow.show();
    const startupUrl = extractProtocolUrl(process.argv);
    if (startupUrl) handleProtocolUrl(startupUrl);
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting && tray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  if (!supportedOs) {
    reportNeedsWindows11(winBuild);
    mainWindow.loadFile(path.join(__dirname, '../renderer/unsupported-os.html'), {
      query: { build: String(winBuild) },
    });
    return;
  }

  shm.init();
  initVirtualCameraDriver();
  mainWindow.loadURL(`${APP_ORIGIN}/studio`);
}

// ---------------------------------------------------------------------------
// 6. System Tray & Application Menu
// ---------------------------------------------------------------------------
function setupTrayAndMenu() {
  const baseIcon = loadAppIcon();
  const trayIcon = baseIcon.isEmpty() ? baseIcon : baseIcon.resize({ width: 16, height: 16 });
  tray = new Tray(trayIcon);
  tray.setToolTip('FlipFaces — Virtual Camera Ready');

  const showMainWindow = () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  };

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Open FlipFaces Studio',
      click: showMainWindow,
    },
    {
      label: 'Check for Updates',
      click: () => checkForUpdatesManual(),
    },
    { type: 'separator' },
    {
      label: 'Quit FlipFaces',
      click: () => {
        isQuitting = true;
        stopVirtualCameraDriver();
        shm.dispose();
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(contextMenu);
  tray.on('double-click', showMainWindow);

  const appMenu = Menu.buildFromTemplate([
    {
      label: 'FlipFaces',
      submenu: [
        { label: 'Studio', click: () => mainWindow?.loadURL(`${APP_ORIGIN}/studio`) },
        { label: 'Dashboard', click: () => mainWindow?.loadURL(`${APP_ORIGIN}/dashboard`) },
        { label: 'Wallet & Credits', click: () => mainWindow?.loadURL(`${APP_ORIGIN}/wallet`) },
        { type: 'separator' },
        {
          label: 'Quit',
          accelerator: 'CmdOrCtrl+Q',
          click: () => {
            isQuitting = true;
            stopVirtualCameraDriver();
            shm.dispose();
            app.quit();
          },
        },
      ],
    },
    {
      label: 'About',
      submenu: [
        { label: 'Check for updates', click: () => checkForUpdatesManual() },
        {
          label: `Version ${app.getVersion()}`,
          enabled: false,
        },
      ],
    },
  ]);
  Menu.setApplicationMenu(appMenu);
}

// ---------------------------------------------------------------------------
// 7. Auto-Updater
// ---------------------------------------------------------------------------
autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

function checkForUpdatesManual() {
  if (!app.isPackaged) {
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'FlipFaces Updates',
      message: `Running development build (${app.getVersion()}). Updates run automatically in packaged releases.`,
    });
    return;
  }
  autoUpdater.checkForUpdatesAndNotify().catch((err) => {
    dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Update Check',
      message: 'Could not reach FlipFaces update server right now.',
      detail: err.message,
    });
  });
}

autoUpdater.on('update-downloaded', (info) => {
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: 'Update Ready',
    message: `FlipFaces ${info.version} has been downloaded.`,
    detail: 'Restart now to apply the update?',
    buttons: ['Restart Now', 'Later'],
    defaultId: 0,
  }).then(({ response }) => {
    if (response === 0) {
      isQuitting = true;
      stopVirtualCameraDriver();
      shm.dispose();
      autoUpdater.quitAndInstall();
    }
  });
});

// ---------------------------------------------------------------------------
// 8. IPC Handlers
// ---------------------------------------------------------------------------
function assertOwnSender(event) {
  const senderUrl = event.senderFrame?.url || '';
  if (!isOwnOrigin(senderUrl)) {
    throw new Error('Unauthorized IPC origin');
  }
}

ipcMain.handle('flipfaces:start-browser-signin', async (event) => {
  assertOwnSender(event);
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  pendingVerifier = verifier;

  const signInUrl = `${APP_ORIGIN}/desktop/sign-in?challenge=${encodeURIComponent(challenge)}`;
  await shell.openExternal(signInUrl);
  return { started: true };
});

ipcMain.on('flipfaces:push-frame', (event, rawBuffer) => {
  if (!isOwnOrigin(event.senderFrame?.url)) return;
  const buf = Buffer.isBuffer(rawBuffer)
    ? rawBuffer
    : ArrayBuffer.isView(rawBuffer)
      ? Buffer.from(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength)
      : Buffer.from(rawBuffer);
  if (buf.byteLength === PAYLOAD_SIZE) {
    shm.pushFrame(buf);
  }
});

ipcMain.on('flipfaces:set-idle', (event) => {
  if (!isOwnOrigin(event.senderFrame?.url)) return;
  shm.setIdle();
});

ipcMain.handle('flipfaces:info', (event) => {
  assertOwnSender(event);
  return {
    name: 'FlipFaces',
    version: app.getVersion(),
    cameraName: 'FlipFaces Camera',
    width: WIDTH,
    height: HEIGHT,
    fps: 30,
  };
});

// ---------------------------------------------------------------------------
// 9. App Lifecycle
// ---------------------------------------------------------------------------
app.whenReady().then(() => {
  setupTrayAndMenu();
  createMainWindow();
  if (app.isPackaged) {
    setTimeout(() => autoUpdater.checkForUpdatesAndNotify().catch(() => {}), 5000);
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  stopVirtualCameraDriver();
  shm.dispose();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    stopVirtualCameraDriver();
    shm.dispose();
    app.quit();
  }
});
