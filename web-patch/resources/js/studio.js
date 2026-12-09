/**
 * Studio: live face transformation with Decart (the customer page).
 * The admin Realism lab has its own copy of the original page: resources/js/lab.js.
 *
 * Follows the Phase 1 lessons (see CLAUDE.md):
 *  - loaded through Vite (Decart's SDK starts a Web Worker that breaks under Next.js);
 *  - uses the published @decartai/sdk from npm;
 *  - sends the reference image and prompt with set() AFTER connect() resolves.
 *
 * Money rules: the browser never decides what is charged. "Go live" asks the
 * server to start a take; the server decides how many seconds to hold (the
 * whole balance, up to a maximum), and which model, instruction and enhance
 * setting to use. The browser only tells the server *that* the session
 * connected, that the first frame arrived, that it is still live (heartbeat),
 * and when it stops. The Decart API key never reaches the browser.
 *
 * The page is a small state machine ("phase"), and the main button always shows it:
 *
 *   off       no camera/video        "Turn on camera" / "Choose video"
 *   ready     camera/video on        "Go live"  (or "Buy credits" if the balance is too low)
 *   starting  connecting, warm-up    "Warming up..." (disabled) + a Cancel link
 *   live      character showing      "Stop"
 *   stopping  settling with server   "Stopping..." (disabled)
 *
 * Every way a take ends goes through endTake(), which always lands back on
 * "ready" (camera still on) or "off" (camera lost). Each take is its own object
 * with its own Decart token, connection and copy of the camera feed, and
 * everything that happens later checks it still belongs to the current take,
 * so an old session can never disturb a new one.
 *
 * Engines: the server picks the live engine for everyone (customers never see which).
 * The start response says "channel": "a" runs the Decart code below exactly as before;
 * "b" hands the take to goLiveB(), which loads ./live/channel-b.js (only then) with a
 * temporary key from our server. Everything else (camera, video file, stage, recording,
 * desktop app, billing) is shared.
 */

const SUPPORTED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MIN_PORTRAIT_SIDE = 512;
const TARGET_LONGEST_SIDE = 768;
// The character appears about 1.1 s after the real movement (Phase 1 measurement), so
// recorded sound, and a video file's sound, are delayed by that much to stay in sync.
const AUDIO_DELAY_SECONDS = 1.1;
const CAMERA_STORAGE_KEY = 'zf_studio_camera';
// The ZaraFace desktop app's virtual camera. It shows this page's own output,
// so it must never be used as the Studio's input (the picture would loop).
// Builds before the rename call it "Zara Face Camera", so both names match.
const OWN_CAMERA = /^(FlipFaces|Zara ?Face) Camera\b/i;
// Software ("virtual") cameras: never picked automatically, because they often show
// nothing or a logo until they're set up. Customers can still choose one themselves.
const VIRTUAL_CAMERA = /flipfaces|zara ?face|senlo|\bobs\b|virtual|manycam|snap camera|xsplit/i;
// A camera that shows no picture within this time gets a "pick another" message.
const NO_PICTURE_SECONDS = 3;
// Generic messages for the second engine: never a provider name.
const LIVE_START_PROBLEM = 'The live session couldn\'t start. Please try again in a moment.';

/** Console messages: details only in development, so production shows no provider names. */
function logProblem(text, error) {
    if (import.meta.env?.DEV) console.warn(text, error);
    else console.warn(text);
}

/**
 * Which camera to open: the customer's remembered choice if it's still connected,
 * otherwise the first real webcam. Returns null when there's no good choice yet
 * (for example before camera permission, when browsers hide camera names).
 * ZaraFace Camera is never a choice (it shows this page's own output).
 */
export function chooseCamera(devices, remembered) {
    const cameras = devices.filter((device) => device.kind === 'videoinput' && device.deviceId && !OWN_CAMERA.test(device.label));
    if (remembered && cameras.some((camera) => camera.deviceId === remembered)) return { deviceId: remembered, chosen: true };
    const webcam = cameras.find((camera) => camera.label && !VIRTUAL_CAMERA.test(camera.label));
    return webcam ? { deviceId: webcam.deviceId, chosen: false } : null;
}

function loadImage(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('That file isn\'t an image we can read. Please choose a JPEG, PNG or WebP photo.'));
        img.src = src;
    });
}

/** Channel "b": does a previously uploaded photo still load? (A slow answer counts as yes.) */
function imageLoads(src) {
    return new Promise((resolve) => {
        const img = new Image();
        const timer = setTimeout(() => resolve(true), 6000);
        img.onload = () => {
            clearTimeout(timer);
            resolve(true);
        };
        img.onerror = () => {
            clearTimeout(timer);
            resolve(false);
        };
        img.referrerPolicy = 'no-referrer';
        img.src = src;
    });
}

/** Shrinks a portrait to about 768px on its longest side, never below 512px on its shortest. */
async function preparePortrait(blob) {
    if (!SUPPORTED_IMAGE_TYPES.includes(blob.type)) {
        throw new Error('Please choose a JPEG, PNG or WebP photo.');
    }
    const objectUrl = URL.createObjectURL(blob);
    try {
        const img = await loadImage(objectUrl);
        const { naturalWidth: width, naturalHeight: height } = img;
        if (width < MIN_PORTRAIT_SIDE || height < MIN_PORTRAIT_SIDE) {
            throw new Error(`This photo is ${width} × ${height} pixels. Please choose one that is at least ${MIN_PORTRAIT_SIDE} × ${MIN_PORTRAIT_SIDE}.`);
        }
        const scale = Math.min(1, Math.max(TARGET_LONGEST_SIDE / Math.max(width, height), MIN_PORTRAIT_SIDE / Math.min(width, height)));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        const prepared = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
        if (!prepared) throw new Error('We couldn\'t prepare that photo. Please try another one.');
        return prepared;
    } finally {
        URL.revokeObjectURL(objectUrl);
    }
}

/**
 * Starts the Studio on the page. `deps` lets the browser tests (tests/js) swap in a
 * pretend Decart SDK and skip real image decoding; the real page passes nothing.
 */
export function initStudio(root, deps = {}) {
    // The Decart SDK (and the large LiveKit video library it uses) isn't part of the
    // first download: it's fetched in the background once the camera preview shows.
    let sdkPromise = null;
    const loadSdk = deps.loadSdk ?? (() => (sdkPromise ??= import('@decartai/sdk').catch((error) => {
        sdkPromise = null;
        throw error;
    })));
    const preparePortraitFn = deps.preparePortrait ?? preparePortrait;
    // The second engine's code: fetched only when the server uses it.
    let channelBPromise = null;
    const loadChannelB = deps.loadChannelB ?? (() => (channelBPromise ??= import('./live/channel-b.js').catch((error) => {
        channelBPromise = null;
        throw error;
    })));
    // Channel "b" prepares a customer's own photo with its own tools (face check, crop).
    let photoToolsPromise = null;
    const loadPhotoTools = deps.loadPhotoTools ?? (() => (photoToolsPromise ??= import('./live/photo.js').catch((error) => {
        photoToolsPromise = null;
        throw error;
    })));
    const checkImageFn = deps.checkImage ?? imageLoads;

    const config = JSON.parse(root.dataset.config);
    const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content ?? '';

    const ref = (name) => root.querySelector(`[data-ref="${name}"]`);
    const refs = (name) => [...root.querySelectorAll(`[data-ref="${name}"]`)];
    const ui = {
        availableTime: ref('available-time'),
        characters: refs('character'),
        uploadTile: ref('upload-tile'),
        uploadPlus: ref('upload-plus'),
        uploadPreview: ref('upload-preview'),
        portraitInput: ref('portrait-input'),
        rightsRow: ref('rights-row'),
        rights: ref('rights'),
        portraitError: ref('portrait-error'),
        statusDot: ref('status-dot'),
        statusText: ref('status-text'),
        timeLeft: ref('time-left'),
        message: ref('message'),
        sources: refs('source'),
        cameraButton: ref('camera-button'),
        cameraMenu: ref('camera-menu'),
        cameraProblem: ref('camera-problem'),
        youTile: ref('you-tile'),
        cameraVideo: ref('camera-video'),
        cameraPlaceholder: ref('camera-placeholder'),
        videoInput: ref('video-input'),
        videoConsentRow: ref('video-consent-row'),
        videoConsent: ref('video-consent'),
        outputVideo: ref('output-video'),
        outputPlaceholder: ref('output-placeholder'),
        stageBackdrops: refs('stage-backdrop'),
        liveBadge: ref('live-badge'),
        engineNotice: ref('engine-notice'),
        liveClock: ref('live-clock'),
        warming: ref('warming'),
        recordingBadge: ref('recording-badge'),
        mainButton: ref('main-button'), // missing when the page loaded with no credits
        buyButton: ref('buy-button'),
        cancelButton: ref('cancel-button'),
        hint: ref('hint'),
        recordControls: ref('record-controls'),
        recordButton: ref('record-button'),
        recordDot: ref('record-dot'),
        recordLabel: ref('record-label'),
        recordTime: ref('record-time'),
        soundToggle: ref('sound-toggle'),
        streamingToggle: ref('streaming-toggle'), // not on the page inside the desktop app
        streamingRow: ref('streaming-row'),
        streamOpen: ref('stream-open'),
    };

    const state = {
        available: Number(root.dataset.available),
        availableSeconds: config.availableSeconds,
        phase: 'off', // off | ready | starting | live | stopping (see the top of this file)
        source: 'camera', // 'camera' or 'file'
        camera: null, // our own MediaStream (webcam, or the video file drawn on a canvas); never handed to Decart directly
        file: null, // { video, duration, stop(), audio } while a video file is loaded
        // Character: a sample's id, or 'upload'. portrait = the resized Blob for Decart (stays in this tab).
        characterId: null,
        portrait: null,
        uploadPortrait: null,
        loadingCharacter: false,
        take: null, // the current take (see newTake())
        timers: [], // the current take's timers
        recording: null, // { recorder, startedAt, timer, stopParts }
        mic: null,
        // For support diagnostics when a take fails.
        cameraPreviewOk: false,
        lastConnectivity: null,
        connectivityChecked: false,
        lastConnectionState: null,
    };

    const NETWORK_ADVICE = 'Your network may be blocking live video. Try a different Wi-Fi or a phone hotspot, and turn off any VPN.';

    // ---------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------

    const url = (name, takeId) => config.urls[name].replace('__TAKE__', takeId);
    const show = (el, visible = true) => el?.classList.toggle('hidden', !visible);
    const showFlex = (el, visible = true) => {
        el?.classList.toggle('hidden', !visible);
        el?.classList.toggle('flex', visible);
    };

    async function post(path, body = {}) {
        const response = await fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-TOKEN': csrfToken },
            body: JSON.stringify(body),
            credentials: 'same-origin',
        });
        const data = await response.json().catch(() => ({}));
        return { ok: response.ok, status: response.status, data };
    }

    const MESSAGE_STYLES = {
        info: ['bg-white/10', 'text-white'],
        success: ['bg-emerald-400/15', 'text-emerald-100'],
        warning: ['bg-brand-butter', 'text-brand-navy'],
        error: ['bg-brand-pink', 'text-brand-navy'],
    };

    function appendLink(box, href, text) {
        const link = document.createElement('a');
        link.href = href;
        link.className = 'ml-1 font-bold underline';
        link.textContent = text;
        box.append(' ', link);
    }

    function showMessage(text, kind = 'info', { buyLink = false, helpLink = false } = {}) {
        const box = ui.message;
        box.classList.remove('hidden', ...Object.values(MESSAGE_STYLES).flat());
        box.classList.add(...MESSAGE_STYLES[kind]);
        box.textContent = text;
        if (buyLink) appendLink(box, config.urls.buyCredits, 'Buy credits');
        if (helpLink) appendLink(box, config.urls.connectionHelp, 'Help with connection problems');
    }

    function hideMessage() {
        ui.message.classList.add('hidden');
    }

    function describeError(error) {
        if (!error) return { error: null, error_code: null };
        const message = error instanceof Error ? error.message : (error.message ?? String(error));
        return { error: String(message).slice(0, 500), error_code: error.code ? String(error.code).slice(0, 100) : null };
    }

    function withTimeout(promise, ms) {
        return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out')), ms))]);
    }

    /** "0:42", "12:05" */
    function formatClock(totalSeconds) {
        const s = Math.max(0, Math.floor(totalSeconds));
        return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    }

    /** "8 min 20 sec", "45 sec", "1 hr 5 min" (same as App\Support\Credits::duration). */
    function formatDuration(totalSeconds) {
        const s = Math.max(0, Math.floor(totalSeconds));
        const parts = [];
        if (Math.floor(s / 3600)) parts.push(`${Math.floor(s / 3600)} hr`);
        if (Math.floor((s % 3600) / 60)) parts.push(`${Math.floor((s % 3600) / 60)} min`);
        if (s % 60 || s === 0) parts.push(`${s % 60} sec`);
        return parts.join(' ');
    }

    function storageGet(key) {
        try {
            return window.localStorage.getItem(key);
        } catch {
            return null;
        }
    }

    function storageSet(key, value) {
        try {
            window.localStorage.setItem(key, value);
        } catch {
            // Private window or blocked storage: the choice just isn't remembered.
        }
    }

    function later(fn, ms) {
        const id = setTimeout(fn, ms);
        state.timers.push(() => clearTimeout(id));
    }

    function every(fn, ms) {
        const id = setInterval(fn, ms);
        state.timers.push(() => clearInterval(id));
    }

    function clearTimers() {
        state.timers.forEach((clear) => clear());
        state.timers = [];
    }

    const stopTracks = (stream) => stream?.getTracks().forEach((track) => track.stop());

    /** Is the take still the one on screen? Anything that happens later checks this first. */
    const isCurrent = (take) => !!take && state.take === take && !take.ended;

    /** The camera (or video file) is really still running, not just remembered. */
    const sourceAlive = () => !!state.camera && state.camera.getVideoTracks().some((track) => track.readyState === 'live');

    function setAvailable(credits, creditsPerSecond = config.creditsPerSecond ?? 1) {
        if (typeof credits !== 'number') return;
        state.available = credits;
        state.availableSeconds = Math.floor(Math.max(0, credits) / creditsPerSecond);
        ui.availableTime.textContent = formatDuration(state.availableSeconds);
    }

    const canAfford = () => state.availableSeconds >= config.minSeconds;

    function setPhase(phase) {
        state.phase = phase;
        render();
    }

    // ---------------------------------------------------------------------
    // The main button, status pill and the one line of guidance
    // ---------------------------------------------------------------------

    /** What's still needed before "Go live", in plain words (or null when ready). */
    function missingStep() {
        if (state.loadingCharacter) return 'Getting your character ready...';
        if (!state.portrait) return state.characterId === 'upload' ? 'Upload a clear, front-facing photo to go live.' : 'Pick a character above to go live.';
        if (state.characterId === 'upload' && !ui.rights.checked) return 'Tick the box under the characters to go live.';
        if (state.source === 'file' && !ui.videoConsent.checked) return 'Tick the box under your video to go live.';
        return null;
    }

    function render() {
        const { phase } = state;
        const inTake = ['starting', 'live', 'stopping'].includes(phase);
        const outOfCredits = !canAfford() && !inTake;
        const take = state.take;

        // Main button (or "Buy credits" once the balance has run out).
        if (ui.mainButton) {
            show(ui.mainButton, !outOfCredits);
            ui.buyButton.classList.toggle('hidden', !outOfCredits);
            ui.buyButton.classList.toggle('inline-flex', outOfCredits);

            const [label, disabled] = {
                off: [state.source === 'file' ? 'Choose video' : 'Turn on camera', false],
                ready: ['Go live', missingStep() !== null],
                starting: ['Warming up...', true],
                live: ['Stop', false],
                stopping: ['Stopping...', true],
            }[phase];
            ui.mainButton.textContent = label;
            ui.mainButton.disabled = disabled;
            ui.mainButton.dataset.phase = phase;
            const red = phase === 'live' || phase === 'stopping';
            ui.mainButton.classList.toggle('bg-brand-blue', !red);
            ui.mainButton.classList.toggle('hover:bg-brand-blue-dark', !red);
            ui.mainButton.classList.toggle('bg-red-600', red);
            ui.mainButton.classList.toggle('hover:bg-red-700', red);
        }
        show(ui.cancelButton, phase === 'starting');

        // The one line under the main button.
        let hint;
        if (outOfCredits) hint = 'You need credits to go live. 1 credit = 1 second.';
        else if (phase === 'off') hint = 'Free preview. Billing starts only when you go live.';
        else if (phase === 'ready') {
            hint = missingStep()
                ?? (state.source === 'file'
                    ? 'Billing starts when you connect, including a 5 to 10 second warm-up. Keep this tab in front while your video plays.'
                    : 'Billing starts when you connect, including a 5 to 10 second warm-up.');
        } else if (phase === 'live') hint = 'Tap another character to switch. It doesn\'t cost extra.';
        else if (phase === 'starting') hint = 'Connecting. You only pay from the moment the session connects.';
        else hint = '';
        ui.hint.textContent = hint;

        // Status pill, and the LIVE badge on the stage.
        const liveClock = formatClock((performance.now() - (take?.liveAt ?? performance.now())) / 1000);
        const [text, dot] = {
            off: [state.source === 'file' ? 'No video yet' : 'Camera off', 'bg-white/50'],
            ready: ['Ready', 'bg-emerald-400'],
            starting: ['Warming up', 'bg-brand-butter'],
            live: [`Live ${liveClock}`, 'bg-red-500'],
            stopping: ['Stopping', 'bg-white/50'],
        }[phase];
        ui.statusText.textContent = text;
        ui.statusDot.className = `h-2 w-2 rounded-full ${dot}${phase === 'live' ? ' animate-pulse' : ''}`;
        if (!inTake) ui.timeLeft.textContent = '';
        show(ui.liveBadge, phase === 'live');
        if (ui.liveClock) ui.liveClock.textContent = phase === 'live' ? liveClock : '';

        // The empty stage says what to do next (over the blurred character).
        ui.outputPlaceholder.textContent = outOfCredits ? 'Add credits to go live'
            : phase === 'off' ? (state.source === 'file' ? 'Choose a video to begin' : 'Turn on your camera to begin')
                : 'Press Go live to see your character';

        // Source switch and camera picker can't change mid-take.
        ui.sources.forEach((button) => {
            button.setAttribute('aria-pressed', String(button.dataset.source === state.source));
            button.disabled = inTake;
        });
        ui.cameraButton.disabled = inTake;
        if (inTake) closeCameraMenu();
        ui.videoConsent.disabled = inTake;

        // Recording: always shown; usable only while live.
        const canRecord = phase === 'live' && typeof MediaRecorder !== 'undefined';
        ui.recordButton.disabled = !canRecord && !state.recording;
        ui.soundToggle.disabled = !canRecord || !!state.recording;
        if (canRecord || state.recording) ui.recordControls.removeAttribute('title');
        else ui.recordControls.title = 'Go live to record';
    }

    ui.mainButton?.addEventListener('click', async () => {
        if (state.phase === 'off') {
            if (state.source === 'file') {
                ui.videoInput.click();
            } else {
                await turnOnCamera();
            }
        } else if (state.phase === 'ready') {
            await goLive();
        } else if (state.phase === 'live') {
            await endTake(state.take, 'user_stop');
        }
    });

    ui.cancelButton.addEventListener('click', () => {
        if (state.phase === 'starting') endTake(state.take, 'user_stop', null, null, { headline: 'Cancelled' });
    });

    // ---------------------------------------------------------------------
    // 1. Characters: samples, or the customer's own upload
    // ---------------------------------------------------------------------

    function markCharacter(id) {
        ui.characters.forEach((button) => button.setAttribute('aria-pressed', String(Number(button.dataset.id) === id)));
        ui.uploadTile.setAttribute('aria-pressed', String(id === 'upload'));
        showFlex(ui.rightsRow, id === 'upload');
        const sample = ui.characters.find((button) => Number(button.dataset.id) === id);
        setBackdrop(id === 'upload' ? (state.uploadPortrait && ui.uploadPreview.src) : sample?.dataset.image);
        if (state.phase === 'live' && state.take?.channel !== 'b') {
            // A short fade while the new character takes over (no fade with reduced motion: no transition).
            ui.outputVideo.classList.add('opacity-0');
            setTimeout(() => ui.outputVideo.classList.remove('opacity-0'), 200);
        }
    }

    /** The stage's empty state: the chosen character, blurred; two layers crossfade in 200 ms. */
    function setBackdrop(src) {
        const [first, second] = ui.stageBackdrops;
        if (!src || !first || !second) return;
        const current = first.classList.contains('opacity-100') ? first : (second.classList.contains('opacity-100') ? second : null);
        if (current?.getAttribute('src') === src) return;
        const next = current === first ? second : first;
        next.onload = () => {
            next.classList.replace('opacity-0', 'opacity-100');
            current?.classList.replace('opacity-100', 'opacity-0');
        };
        next.src = src;
    }

    async function selectSample(button) {
        const id = Number(button.dataset.id);
        if (state.characterId === id && state.portrait) return;
        state.characterId = id;
        state.portrait = null;
        state.loadingCharacter = true;
        markCharacter(id);
        show(ui.portraitError, false);
        render();
        try {
            const response = await fetch(button.dataset.image, { credentials: 'same-origin' });
            if (!response.ok) throw new Error('We couldn\'t load that character. Please try another one.');
            const portrait = await preparePortraitFn(await response.blob());
            if (state.characterId !== id) return; // another character was picked meanwhile
            state.portrait = portrait;
            applyCharacter(state.take);
        } catch (error) {
            if (state.characterId === id) {
                ui.portraitError.textContent = error.message;
                show(ui.portraitError, true);
            }
        } finally {
            if (state.characterId === id) state.loadingCharacter = false;
            render();
        }
    }

    function selectUpload() {
        state.characterId = 'upload';
        state.portrait = state.uploadPortrait;
        state.loadingCharacter = false;
        markCharacter('upload');
        show(ui.portraitError, false);
        if (!state.uploadPortrait) ui.portraitInput.click();
        applyCharacter(state.take);
        render();
    }

    ui.characters.forEach((button) => button.addEventListener('click', () => selectSample(button)));

    ui.uploadTile.addEventListener('click', () => {
        // Tapping the upload tile again lets you choose a different photo.
        if (state.characterId === 'upload' && state.uploadPortrait) {
            ui.portraitInput.click();
            return;
        }
        selectUpload();
    });

    ui.portraitInput.addEventListener('change', async () => {
        const file = ui.portraitInput.files?.[0];
        ui.portraitInput.value = '';
        if (!file) return;
        show(ui.portraitError, false);
        let warnings = [];
        try {
            if (config.channel === 'b') {
                state.loadingCharacter = true;
                render();
                const prepared = await (await loadPhotoTools()).preparePhoto(file);
                state.uploadPortrait = prepared.blob;
                warnings = prepared.warnings;
            } else {
                state.uploadPortrait = await preparePortraitFn(file);
            }
            if (ui.uploadPreview.src) URL.revokeObjectURL(ui.uploadPreview.src);
            ui.uploadPreview.src = URL.createObjectURL(state.uploadPortrait);
            show(ui.uploadPreview, true);
            show(ui.uploadPlus, false);
            ui.rights.checked = false; // a new photo needs a new confirmation
            selectUpload();
            if (warnings.length) showMessage(warnings.join(' '), 'warning');
        } catch (error) {
            ui.portraitError.textContent = error.message;
            show(ui.portraitError, true);
        } finally {
            if (config.channel === 'b') state.loadingCharacter = false;
        }
        render();
    });

    ui.rights.addEventListener('change', () => {
        applyCharacter(state.take);
        render();
    });

    /**
     * During a take, send the chosen character over the SAME Decart session with set():
     * no reconnecting and no new take, so it costs nothing extra. Our server only
     * records the switch.
     */
    function applyCharacter(take) {
        if (!isCurrent(take) || !take.realtime || !take.connectedSent) return;
        if (!state.portrait || (state.characterId === 'upload' && !ui.rights.checked)) return;

        const portrait = state.portrait;
        const characterId = state.characterId === 'upload' ? null : state.characterId;
        if (take.appliedPortrait === portrait) return;
        take.appliedPortrait = portrait;

        const run = take.applying.then(async () => {
            if (!isCurrent(take)) return;
            const { prompt, enhance } = take.settings;
            const first = !take.faceApplied;
            try {
                await take.realtime.set({ prompt, image: portrait, enhance });
                take.faceApplied = true;
                take.transformReady = true;
                // Only a change after the first face counts as a switch.
                if (!first && isCurrent(take)) post(url('character', take.id), { character_id: characterId }).catch(() => {});
            } catch (error) {
                take.appliedPortrait = null;
                if (first) throw error; // the take can't work without a face: goLive() handles it
                logProblem('[studio] could not switch character', error);
                if (isCurrent(take)) showMessage('We couldn\'t switch the character just now. Please try again.', 'warning');
            }
        });
        take.applying = run.catch(() => {}); // a failure never blocks the next switch
        return run;
    }

    // ---------------------------------------------------------------------
    // 2. Source: camera (default) or a video file
    // ---------------------------------------------------------------------

    function describeCameraError(error) {
        switch (error?.name) {
            case 'NotAllowedError':
            case 'SecurityError':
                return 'Your camera is blocked. Click the camera icon in the address bar, choose "Allow", then try again.';
            case 'NotFoundError':
            case 'OverconstrainedError':
                return 'No camera was found. Plug in a webcam (or check it\'s switched on), then try again.';
            case 'NotReadableError':
            case 'AbortError':
                return 'Your camera is being used by another app (for example Zoom or Teams). Close that app, then try again.';
            default:
                return 'We couldn\'t start your camera. Please check it\'s connected and allowed, then try again.';
        }
    }

    async function openCamera(deviceId) {
        const video = { frameRate: config.camera.fps, width: config.camera.width, height: config.camera.height };
        if (deviceId) video.deviceId = { exact: deviceId };
        return navigator.mediaDevices.getUserMedia({ video, audio: false });
    }

    async function listCameras() {
        const devices = (await navigator.mediaDevices.enumerateDevices?.().catch(() => [])) ?? [];
        return devices.filter((device) => device.kind === 'videoinput' && !OWN_CAMERA.test(device.label));
    }

    /**
     * Turns on a camera. With no camera given: the remembered choice if it's still
     * connected, else the first real webcam. `chosen` means the customer picked it
     * (then a virtual camera is fine); otherwise a virtual camera is swapped for a
     * real webcam when there is one. ZaraFace Camera is never used.
     */
    async function turnOnCamera(deviceId, { chosen = false } = {}) {
        hideMessage();
        showCameraProblem(null);
        if (!navigator.mediaDevices?.getUserMedia) {
            showMessage('This browser can\'t use a camera. Please use the latest Chrome on a computer.', 'error');
            return;
        }
        if (deviceId === undefined) {
            const choice = chooseCamera(await listCameras(), storageGet(CAMERA_STORAGE_KEY));
            deviceId = choice?.deviceId ?? null;
            chosen = choice?.chosen ?? false;
        }
        let stream;
        try {
            stream = await openCamera(deviceId);
        } catch (error) {
            // The remembered camera may have been unplugged: try the default one.
            if (deviceId && ['OverconstrainedError', 'NotFoundError'].includes(error?.name)) {
                return turnOnCamera(null);
            }
            showMessage(describeCameraError(error), 'error');
            return;
        }
        const label = stream.getVideoTracks()[0]?.label ?? '';
        if (OWN_CAMERA.test(label) || (!chosen && VIRTUAL_CAMERA.test(label))) {
            // The browser's default was a virtual camera (Windows often lists one first).
            // Now that camera names are visible, switch to a real webcam if there is one.
            const current = stream.getVideoTracks()[0]?.getSettings?.().deviceId;
            const webcam = (await listCameras()).find((camera) => camera.deviceId && camera.deviceId !== current && !VIRTUAL_CAMERA.test(camera.label));
            if (webcam) {
                stopTracks(stream);
                if (OWN_CAMERA.test(label)) storageSet(CAMERA_STORAGE_KEY, webcam.deviceId); // open it straight away next time
                return turnOnCamera(webcam.deviceId);
            }
            if (OWN_CAMERA.test(label)) {
                stopTracks(stream);
                showMessage('No webcam was found. Plug one in (or check it\'s switched on), then try again.', 'error');
                return;
            }
            // Only virtual cameras: use it (the menu lets the customer change it).
        }
        stopSource();
        state.camera = stream;
        // Unplugged, switched off, or permission taken away: go back to "Turn on camera".
        stream.getVideoTracks().forEach((track) => track.addEventListener('ended', () => sourceLost(stream)));
        ui.cameraVideo.srcObject = stream;
        ui.cameraVideo.classList.add('-scale-x-100'); // mirror the webcam like a real mirror
        show(ui.cameraPlaceholder, false);
        sourceStarted();
        post(config.urls.analytics, { name: 'camera_allowed' }).catch(() => {});
        await fillCameraMenu(stream);
        watchForCameraPicture(stream);
    }

    // The camera menu on the "You" tile: every camera except ZaraFace Camera.

    function showCameraProblem(text) {
        ui.cameraProblem.textContent = text ?? '';
        show(ui.cameraProblem, !!text);
    }

    async function fillCameraMenu(stream) {
        const cameras = await listCameras();
        const current = stream.getVideoTracks()[0]?.getSettings?.().deviceId;
        ui.cameraMenu.replaceChildren(...cameras.map((camera, i) => {
            const item = document.createElement('button');
            item.type = 'button';
            item.setAttribute('role', 'menuitemradio');
            item.setAttribute('aria-checked', String(camera.deviceId === current));
            item.dataset.deviceId = camera.deviceId;
            item.className = 'flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-white/85 transition hover:bg-white/10 hover:text-white focus:bg-white/10 focus:outline-none aria-checked:bg-brand-blue aria-checked:font-semibold aria-checked:text-white';
            item.textContent = camera.label || `Camera ${i + 1}`;
            item.addEventListener('click', () => pickCamera(camera.deviceId));
            return item;
        }));
        showFlex(ui.cameraButton, cameras.length > 0 && state.source === 'camera');
    }

    function openCameraMenu() {
        if (!ui.cameraMenu.children.length || ui.cameraButton.disabled) return;
        show(ui.cameraMenu, true);
        ui.cameraButton.setAttribute('aria-expanded', 'true');
        (ui.cameraMenu.querySelector('[aria-checked="true"]') ?? ui.cameraMenu.firstElementChild)?.focus();
    }

    function closeCameraMenu() {
        show(ui.cameraMenu, false);
        ui.cameraButton.setAttribute('aria-expanded', 'false');
    }

    function pickCamera(deviceId) {
        closeCameraMenu();
        if (state.phase !== 'ready' && state.phase !== 'off') return;
        storageSet(CAMERA_STORAGE_KEY, deviceId);
        turnOnCamera(deviceId, { chosen: true });
    }

    /** A camera that shows nothing within 3 seconds: say so on the tile and open the menu. */
    function watchForCameraPicture(stream) {
        const video = ui.cameraVideo;
        const hasPicture = () => video.readyState >= 2 && video.videoWidth > 0;
        video.addEventListener('loadeddata', () => {
            if (state.camera === stream) showCameraProblem(null);
        }, { once: true });
        setTimeout(() => {
            if (state.camera !== stream || state.source !== 'camera' || state.take || hasPicture()) return;
            showCameraProblem('No picture from this camera — pick another');
            openCameraMenu();
        }, NO_PICTURE_SECONDS * 1000);
    }

    ui.cameraButton.addEventListener('click', (event) => {
        event.stopPropagation();
        if (ui.cameraMenu.classList.contains('hidden')) openCameraMenu();
        else closeCameraMenu();
    });
    document.addEventListener('click', (event) => {
        if (!ui.youTile.contains(event.target)) closeCameraMenu();
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !ui.cameraMenu.classList.contains('hidden')) {
            closeCameraMenu();
            ui.cameraButton.focus();
        }
    });

    /**
     * A video file plays in this browser tab and is drawn onto a 1280 x 720 canvas
     * (fitted, with black bars if needed), which is sent to Decart like a camera.
     * The file is never uploaded to our server.
     */
    async function loadVideoFile(file) {
        hideMessage();
        const video = document.createElement('video');
        video.playsInline = true;
        video.preload = 'auto';
        video.src = URL.createObjectURL(file);
        const release = () => URL.revokeObjectURL(video.src);

        try {
            await new Promise((resolve, reject) => {
                video.onloadedmetadata = resolve;
                video.onerror = () => reject(new Error('unreadable'));
            });
        } catch {
            release();
            showMessage('That video can\'t be played in this browser. Try an MP4 (H.264) or WebM file.', 'error');
            return;
        }
        if (!Number.isFinite(video.duration) || video.duration <= 0) {
            release();
            showMessage('We couldn\'t read how long this video is. Try saving it as an MP4 file.', 'error');
            return;
        }
        if (video.duration > config.videoMaxSeconds + 0.5) {
            release();
            showMessage(`This video is ${formatClock(video.duration)} long. Videos can be up to ${formatDuration(config.videoMaxSeconds)}. Please trim it or choose a shorter one.`, 'error');
            return;
        }

        const canvas = document.createElement('canvas');
        canvas.width = config.camera.width;
        canvas.height = config.camera.height;
        const ctx = canvas.getContext('2d');
        let running = true;
        // Redraw every animation frame, even while the video is paused, so Decart keeps
        // receiving frames during the warm-up (the video waits on its first frame until then).
        const draw = () => {
            if (!running) return;
            if (video.readyState >= 2 && video.videoWidth > 0) {
                const scale = Math.min(canvas.width / video.videoWidth, canvas.height / video.videoHeight);
                const width = video.videoWidth * scale;
                const height = video.videoHeight * scale;
                ctx.fillStyle = '#000';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                ctx.drawImage(video, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
            }
            requestAnimationFrame(draw);
        };
        video.currentTime = 0;
        draw();

        stopSource();
        state.camera = canvas.captureStream(config.camera.fps?.ideal ?? 30);
        state.file = {
            video,
            duration: video.duration,
            audio: null,
            stop: () => {
                running = false;
                video.pause();
                release();
            },
        };
        video.addEventListener('ended', () => {
            const take = state.take;
            if (state.file?.video === video && isCurrent(take)) endTake(take, 'video_ended');
        });
        ui.cameraVideo.srcObject = state.camera;
        ui.cameraVideo.classList.remove('-scale-x-100'); // a file isn't mirrored
        show(ui.cameraPlaceholder, false);
        ui.videoConsent.checked = false; // a new video needs a new confirmation
        showFlex(ui.videoConsentRow, true);
        sourceStarted();
    }

    ui.videoInput.addEventListener('change', () => {
        const file = ui.videoInput.files?.[0];
        ui.videoInput.value = '';
        if (file) loadVideoFile(file);
    });

    ui.videoConsent.addEventListener('change', render);

    /** The video file's sound, delayed to match the character, to the speakers and for recordings. */
    function fileAudio() {
        if (!state.file) return null;
        if (!state.file.audio) {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) return null;
            const ctx = new AudioCtx();
            const delay = ctx.createDelay(5);
            delay.delayTime.value = AUDIO_DELAY_SECONDS;
            ctx.createMediaElementSource(state.file.video).connect(delay);
            delay.connect(ctx.destination);
            const output = ctx.createMediaStreamDestination();
            delay.connect(output);
            state.file.audio = { ctx, output };
            const stop = state.file.stop;
            state.file.stop = () => {
                stop();
                ctx.close().catch(() => {});
            };
        }
        state.file.audio.ctx.resume().catch(() => {});
        return state.file.audio;
    }

    function sourceStarted() {
        state.cameraPreviewOk = true;
        // The source is showing: fetch the live-session code in the background now,
        // and check the connection quietly (only speaks up if there's a problem).
        if (config.channel === 'b') {
            loadChannelB().catch(() => {});
        } else {
            loadSdk().catch(() => {});
            autoCheckConnection();
        }
        setPhase('ready');
    }

    function stopSource() {
        stopTracks(state.camera);
        state.camera = null;
        state.file?.stop();
        state.file = null;
        ui.cameraVideo.srcObject = null;
        show(ui.cameraPlaceholder, true);
        showCameraProblem(null);
        showFlex(ui.videoConsentRow, false);
        if (!state.take) state.phase = 'off';
    }

    /** The camera stopped by itself (unplugged, switched off, permission revoked). */
    function sourceLost(stream) {
        if (state.camera !== stream) return; // an old camera we already replaced
        const message = 'Your camera stopped (it may have been unplugged, or its permission was turned off). Turn it back on to continue.';
        if (state.take) {
            endTake(state.take, 'camera_lost', null, 'Turn your camera back on to continue.', { kind: 'warning', headline: 'Your camera stopped' });
            return;
        }
        stopSource();
        showMessage(message, 'warning');
        setPhase('off');
    }

    ui.sources.forEach((button) => button.addEventListener('click', () => {
        if (state.take) return;
        const source = button.dataset.source;
        if (source === state.source) {
            // "Video file" again: choose a different video.
            if (source === 'file') ui.videoInput.click();
            return;
        }
        stopSource();
        hideMessage();
        state.source = source;
        ui.cameraPlaceholder.textContent = source === 'file' ? 'No video chosen' : 'Camera is off';
        showFlex(ui.cameraButton, false);
        closeCameraMenu();
        setPhase('off');
        if (source === 'file') ui.videoInput.click();
    }));

    // ---------------------------------------------------------------------
    // 3. Automatic connection check: Decart's basic check needs no token and
    //    starts no session, so it's free. (The "deep" check starts a real
    //    session, so it's never used.) Silent unless there's a problem.
    // ---------------------------------------------------------------------

    async function checkConnectivity() {
        const { createDecartClient } = await loadSdk();
        const client = createDecartClient({
            apiKeyProvider: async () => {
                throw new Error('The basic connectivity check needs no token.');
            },
        });
        const report = await withTimeout(client.realtime.checkConnectivity(), 15000);

        return {
            quality: report.quality,
            transport: report.metrics?.transport ?? 'failed',
            rtt_ms: Number.isFinite(report.metrics?.rttMs) ? Math.round(report.metrics.rttMs) : null,
            reasons: (report.reasons ?? []).slice(0, 5).map((reason) => String(reason).slice(0, 300)),
        };
    }

    /** One plain message for a problem, or null when the connection looks fine. */
    function connectivityProblem(result) {
        if (result.quality === 'critical' || result.transport === 'failed') return NETWORK_ADVICE;
        if (result.transport === 'relay') return 'Your network blocks the fastest route for live video, so a session may be slow or may not connect. If it doesn\'t work, try a different Wi-Fi or a phone hotspot, and turn off any VPN.';
        if (result.quality === 'poor') return 'Your connection is slow, so live video may lag or freeze. A stronger signal or a different network will help.';
        return null;
    }

    async function autoCheckConnection() {
        if (state.connectivityChecked) return;
        state.connectivityChecked = true;
        try {
            state.lastConnectivity = await checkConnectivity();
            const problem = connectivityProblem(state.lastConnectivity);
            if (problem && !state.take) showMessage(problem, 'warning', { helpLink: true });
            post(config.urls.analytics, { name: 'connectivity_test' }).catch(() => {});
        } catch (error) {
            logProblem('[studio] connectivity check failed', error);
            state.connectivityChecked = false; // try again next time the source starts
        }
    }

    /**
     * Send what went wrong to our server for support (Admin → Studio → Takes).
     * Runs the connectivity check now if it hasn't run yet.
     */
    async function reportFailure(takeId, stage, error) {
        let connectivity = state.lastConnectivity ? { ...state.lastConnectivity, tested_before_start: true } : null;
        // The connection check uses the default engine's code, so it isn't fetched for channel "b".
        if (!connectivity && config.channel !== 'b') {
            connectivity = await checkConnectivity()
                .then((result) => ({ ...result, tested_before_start: false }))
                .catch(() => null);
        }

        await post(url('diagnostics', takeId), {
            stage,
            ...describeError(error),
            connection_state: state.lastConnectionState,
            camera_preview_ok: state.cameraPreviewOk,
            connectivity,
        }).catch(() => {});
    }

    // ---------------------------------------------------------------------
    // 4. A live take
    // ---------------------------------------------------------------------

    function newTake() {
        return {
            id: null, // from the server
            ended: false,
            reserved: 0,
            creditsPerSecond: config.creditsPerSecond ?? 1,
            settings: null,
            watermark: null,
            source: state.source,
            input: null, // this take's own copy of the camera feed (Decart switches it off when the session closes)
            realtime: null, // this take's Decart connection
            outputStream: null,
            connectedAt: null, // performance.now() at connection (billing starts then)
            liveAt: null, // performance.now() at the first transformed frame
            connectedSent: false,
            transformReady: false,
            faceApplied: false,
            gotFirstFrame: false,
            warned: false,
            appliedPortrait: null,
            applying: Promise.resolve(),
        };
    }

    async function goLive() {
        if (state.take || state.phase !== 'ready' || missingStep()) return;
        if (!sourceAlive()) {
            sourceLost(state.camera);
            return;
        }
        hideMessage();
        const take = newTake();
        state.take = take;
        setPhase('starting');
        show(ui.outputPlaceholder, false);
        showFlex(ui.warming, true);

        const file = state.file;
        if (file) {
            // The video waits on its first frame until the character is ready.
            file.video.pause();
            file.video.currentTime = 0;
            fileAudio(); // set up the sound now: this click allows audio to play
        }

        // A fresh take every time: the server holds the credits (the whole balance, up to
        // the maximum) and gives us a new short-lived Decart token.
        let started;
        try {
            started = await post(config.urls.start, {
                source: state.source,
                character_id: state.characterId === 'upload' ? null : state.characterId,
                ...(file ? { video_seconds: Math.ceil(file.duration * 10) / 10, video_consent: ui.videoConsent.checked } : {}),
            });
        } catch {
            started = { ok: false, data: { message: 'We couldn\'t reach our server. Check your internet connection and try again.' } };
        }
        if (take.ended) {
            // Cancelled while we waited: give the hold straight back.
            if (started.ok) post(url('stop', started.data.take_id), { reason: 'user_stop' }).catch(() => {});
            return;
        }
        if (!started.ok) {
            const errors = Object.values(started.data?.errors ?? {}).flat();
            const message = errors[0] ?? started.data?.message ?? 'We couldn\'t start the session. Please try again.';
            if (started.data?.error === 'not_enough_credits') setAvailable(0);
            await endTake(take, null, null, message, { kind: 'error', buyLink: started.data?.error === 'not_enough_credits' });
            return;
        }

        // The server decides the model, instruction and enhance setting; use exactly what it recorded.
        Object.assign(take, {
            id: started.data.take_id,
            reserved: started.data.reserved_seconds,
            creditsPerSecond: started.data.credits_per_second ?? 1,
            settings: started.data.settings,
            watermark: started.data.watermark ?? null,
            source: started.data.source ?? state.source,
        });

        // The engine switch: "b" is the second engine; anything else runs the code below as always.
        if (started.data.channel === 'b') {
            await goLiveB(take, started);
            return;
        }

        try {
            const token = started.data.token;
            const { createDecartClient, models } = await loadSdk();
            const client = createDecartClient({ apiKeyProvider: async () => token });

            // Decart switches off the feed it's given when the session closes, so it gets
            // its own copy: our camera stays on for the next take.
            take.input = state.camera.clone();
            const realtime = await client.realtime.connect(take.input, {
                model: models.realtime(take.settings.model),
                onRemoteStream: (stream) => {
                    if (!isCurrent(take)) return;
                    take.outputStream = stream;
                    ui.outputVideo.srcObject = stream;
                    if (take.gotFirstFrame) shareWithDesktopApp(ui.outputVideo); // a reconnect brought a new stream
                    watchForFirstFrame(take);
                },
                onConnectionChange: (connectionState) => handleConnectionChange(take, connectionState),
                onQueuePosition: ({ position }) => {
                    if (isCurrent(take)) showMessage(`The live service is busy. You're number ${position} in the queue; billing hasn't started yet.`, 'info');
                },
            });
            take.realtime = realtime;

            if (!isCurrent(take)) {
                // Stopped or cancelled while connecting: close this connection for good.
                closeConnection(take);
                return;
            }

            // Connected: billing starts now (the server records the time).
            take.connectedAt = performance.now();
            realtime.on('generationTick', () => {
                take.transformReady = true;
            });
            realtime.on('sessionEnded', ({ reason }) => {
                if (!isCurrent(take)) return;
                const message = describeSessionEnd(reason);
                endTake(take, 'session_ended', null, message, { kind: message ? 'warning' : 'info' });
                if (message) reportFailure(take.id, 'session_ended', { message: `sessionEnded: ${reason}` });
            });
            realtime.on('error', (error) => logProblem('[studio] live service error', error));

            const connected = await post(url('connected', take.id), { session_id: realtime.sessionId ?? null });
            if (!isCurrent(take)) return;
            if (connected.data?.ended) {
                await endTake(take, null, connected.data);
                return;
            }
            take.connectedSent = true;
            every(() => tick(take), 250);
            every(() => heartbeat(take), config.heartbeatSeconds * 1000);
            later(() => {
                if (isCurrent(take) && !take.gotFirstFrame) {
                    endTake(take, 'no_frame', null, NETWORK_ADVICE, { kind: 'warning', helpLink: true });
                    reportFailure(take.id, 'first_frame', null);
                }
            }, config.firstFrameTimeoutSeconds * 1000);

            // Phase 1 lesson: send the face and prompt AFTER connect() has resolved.
            await applyCharacter(take);
        } catch (error) {
            if (!isCurrent(take)) return;
            logProblem('[studio] could not start the live session', error);
            const stage = take.connectedAt !== null ? 'set_face' : 'connect';
            await endTake(take, 'error', null, `${NETWORK_ADVICE} Also make sure you're using the latest Chrome.`, { kind: 'warning', helpLink: true, headline: 'We couldn\'t connect to the live service' });
            reportFailure(take.id, stage, error);
        }
    }

    /**
     * Channel "b": the rest of goLive() on the second live engine. Same take flow and the
     * same server calls (connected, heartbeat, first frame, stop), so billing is identical.
     * Its module is loaded only now. No automatic fallback to the other engine.
     *
     *  1. Our server gives a temporary key for this take only (POST /live/key).
     *  2. The character's photo is ready first (uploaded, or reused): never start without it.
     *  3. Connect and start generating; the session ID goes to our server ("connected").
     *  4. Only confirmed character frames reach the stage, recordings and the desktop app
     *     (live/gate.js); the first one counts as the first frame, as on the default engine.
     */
    async function goLiveB(take, started) {
        const live = started.data.live ?? {};
        Object.assign(take, {
            channel: 'b',
            references: { ...(live.references ?? {}) },
            engine: null,
            session: null,
            report: { reference: state.characterId === 'upload' ? 'upload' : 'sample', reference_reuploaded: false },
        });

        try {
            const issued = await post(config.urls.liveKey, { take_id: take.id });
            if (!isCurrent(take)) return;
            if (issued.data?.ended) {
                await endTake(take, null, issued.data, LIVE_START_PROBLEM, { kind: 'warning' });
                return;
            }
            if (!issued.ok || !issued.data?.key) throw Object.assign(new Error('No live key'), { code: 'NO_KEY' });

            const { createEngine } = await loadChannelB();
            take.engine = createEngine({ key: issued.data.key, model: live.model });

            // The photo first: uploaded (or reused) before anything connects.
            const portrait = state.portrait;
            take.appliedPortrait = portrait;
            const referencePath = await referenceUrlB(take, state.characterId === 'upload' ? null : state.characterId, portrait);
            if (!isCurrent(take)) return;

            // Our own copy of the camera (or video file) track, as on the default engine.
            take.input = state.camera.clone();
            const track = take.input.getVideoTracks()[0];
            const { width, height } = track.getSettings?.() ?? {};

            const session = await take.engine.start({
                input: track,
                size: { width, height },
                prompt: take.settings.prompt,
                referencePath,
                mount: ui.outputVideo.parentElement,
                before: ui.outputVideo,
                switchHoldMs: live.switch_hold_ms,
                reconnectSeconds: live.reconnect_seconds,
                onConnected: (sessionId) => connectedB(take, sessionId),
                onGenerating: () => {
                    take.transformReady = true;
                },
                onInterrupted: (interrupted) => {
                    if (isCurrent(take)) showEngineNotice(interrupted ? 'Reconnecting…' : null);
                },
                onEnded: (error) => {
                    if (!isCurrent(take)) return;
                    logProblem('[studio] live session ended', error);
                    state.lastConnectionState = 'disconnected';
                    if (take.gotFirstFrame) {
                        endTake(take, 'connection_lost', null, 'If this keeps happening, try a stronger network or a phone hotspot, and turn off any VPN.', { kind: 'warning', helpLink: true });
                        reportFailure(take.id, 'connection_lost', describeEngineError(error));
                    } else {
                        endTake(take, 'error', null, LIVE_START_PROBLEM, { kind: 'warning', helpLink: true });
                        reportFailure(take.id, 'first_frame', describeEngineError(error));
                    }
                },
            });
            take.session = session;
            take.faceApplied = true;

            // The same shape the rest of the page uses (applyCharacter, closeConnection).
            take.realtime = {
                set: ({ prompt, image }) => setCharacterB(take, prompt, image),
                disconnect: () => {
                    sendEngineReport(take);
                    session.close().catch(() => {});
                    take.session = null;
                },
            };
            if (!isCurrent(take)) {
                closeConnection(take);
                return;
            }

            // Only gated frames: the stage, recordings, the streaming window and the desktop app all use this.
            take.outputStream = session.output;
            ui.outputVideo.srcObject = session.output;
            watchForFirstFrame(take);

            // A character picked during the warm-up goes on now (held until it's ready).
            if (take.connectedSent) applyCharacter(take);
        } catch (error) {
            if (!isCurrent(take)) return;
            logProblem('[studio] could not start the live session', error);
            const stage = take.connectedAt !== null ? 'set_face' : 'connect';
            await endTake(take, 'error', null, LIVE_START_PROBLEM, { kind: 'warning', helpLink: true });
            reportFailure(take.id, stage, describeEngineError(error));
        }
    }

    /** Channel "b": the session exists, so billing starts now (the server records the time). */
    async function connectedB(take, sessionId) {
        if (!isCurrent(take) || take.connectedAt !== null) return;
        take.connectedAt = performance.now();
        state.lastConnectionState = 'connected';

        const connected = await post(url('connected', take.id), { session_id: sessionId ?? null });
        if (!isCurrent(take)) return;
        if (connected.data?.ended) {
            await endTake(take, null, connected.data);
            return;
        }
        take.connectedSent = true;
        every(() => tick(take), 250);
        every(() => heartbeat(take), config.heartbeatSeconds * 1000);
        later(() => {
            if (isCurrent(take) && !take.gotFirstFrame) {
                endTake(take, 'no_frame', null, NETWORK_ADVICE, { kind: 'warning', helpLink: true });
                reportFailure(take.id, 'first_frame', null);
            }
        }, config.firstFrameTimeoutSeconds * 1000);
    }

    /**
     * Channel "b": switch character on the same session. The new photo is uploaded first
     * (the current character keeps showing), then the last good frame is held while the
     * switch takes effect, with a small "Switching…" note.
     */
    async function setCharacterB(take, prompt, image) {
        if (!take.session) return;
        const characterId = image === state.uploadPortrait ? null : state.characterId;
        const referencePath = await referenceUrlB(take, typeof characterId === 'number' ? characterId : null, image);
        if (!isCurrent(take) || !take.session) return;
        showEngineNotice('Switching…');
        try {
            await take.session.switchTo({ prompt, referencePath });
        } finally {
            if (isCurrent(take)) showEngineNotice(null);
        }
    }

    /**
     * The photo's URL on the second engine. Reused when it was uploaded before (our server
     * remembers sample characters, and each customer's own photos for them only) and still
     * loads; otherwise uploaded now with this take's key.
     */
    async function referenceUrlB(take, characterId, image) {
        const sample = characterId !== null ? ui.characters.find((button) => Number(button.dataset.id) === characterId) : null;
        const remember = (body) => post(url('reference', take.id), body).catch(() => null);

        if (sample) {
            const known = take.references[characterId];
            if (known && await checkImageFn(known)) return known;
            if (known) {
                take.report.reference_reuploaded = true;
                delete take.references[characterId];
                remember({ character_id: characterId, url: known, forget: true });
            }
            // The original file, not the resized copy, so our server can confirm it really is this character.
            const original = await fetch(sample.dataset.image, { credentials: 'same-origin' })
                .then((response) => (response.ok ? response.blob() : image))
                .catch(() => image);
            const uploaded = await take.engine.upload(original);
            take.references[characterId] = uploaded;
            remember({ character_id: characterId, url: uploaded });
            return uploaded;
        }

        const hash = await sha256(image);
        if (hash) {
            const known = (await remember({ photo_hash: hash }))?.data?.url;
            if (known && await checkImageFn(known)) return known;
            if (known) {
                take.report.reference_reuploaded = true;
                remember({ photo_hash: hash, url: known, forget: true });
            }
        }
        const uploaded = await take.engine.upload(image);
        if (hash) remember({ photo_hash: hash, url: uploaded });
        return uploaded;
    }

    async function sha256(blob) {
        try {
            const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
            return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
        } catch {
            return null;
        }
    }

    /** Only the error's code goes into diagnostics (never the engine's own wording). */
    function describeEngineError(error) {
        return error ? { message: 'live engine', code: [error.code, error.apiCode].filter((part) => part !== undefined && part !== null).join(':') || null } : null;
    }

    /** The small pill on the stage: "Reconnecting…" or "Switching…" (null hides it). */
    function showEngineNotice(text) {
        if (!ui.engineNotice) return;
        ui.engineNotice.textContent = text ?? '';
        show(ui.engineNotice, !!text);
    }

    /** Channel "b": how the session went, for admins (Admin → Studio → Takes). Sent once. */
    function sendEngineReport(take) {
        if (!take.id || !take.session || take.reportSent) return;
        take.reportSent = true;
        showEngineNotice(null);
        fetch(url('engineReport', take.id), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-TOKEN': csrfToken },
            body: JSON.stringify({ ...take.session.stats, ...take.report }),
            credentials: 'same-origin',
            keepalive: true,
        }).catch(() => {});
    }

    function handleConnectionChange(take, connectionState) {
        if (!isCurrent(take)) return; // an old session closing: not this take's business
        state.lastConnectionState = connectionState;
        if (connectionState === 'generating') take.transformReady = true;
        if (connectionState === 'reconnecting') {
            showMessage('Connection unstable, reconnecting...', 'warning');
        } else if (connectionState === 'disconnected' && take.connectedAt !== null) {
            endTake(take, 'connection_lost', null, 'If this keeps happening, try a stronger network or a phone hotspot, and turn off any VPN.', { kind: 'warning', helpLink: true });
            reportFailure(take.id, 'connection_lost', null);
        } else if ((connectionState === 'connected' || connectionState === 'generating') && take.gotFirstFrame && !take.warned) {
            hideMessage();
        }
    }

    function describeSessionEnd(reason) {
        switch (reason) {
            case 'moderation_violation':
            case 'policy_violation':
                return 'The live service ended the session because the content broke its rules.';
            case 'insufficient_credits':
            case 'session_limit':
                return 'The live service is unavailable right now. Please try again later.';
            default:
                return null;
        }
    }

    /**
     * Tells the server once the first *transformed* frame shows on screen: a frame
     * painted after the server has recorded the connection and the face has been
     * applied (frames before that aren't the transformation yet).
     */
    function watchForFirstFrame(take) {
        const video = ui.outputVideo;
        const check = () => {
            if (!isCurrent(take) || take.gotFirstFrame) return;
            if (take.connectedSent && take.transformReady && video.readyState >= 2 && video.videoWidth > 0) {
                reportFirstFrame(take);
                return;
            }
            schedule();
        };
        const schedule = () => {
            if (typeof video.requestVideoFrameCallback === 'function') {
                video.requestVideoFrameCallback(check);
            } else {
                later(check, 200);
            }
        };
        schedule();
    }

    function reportFirstFrame(take) {
        take.gotFirstFrame = true;
        take.liveAt = performance.now();
        showFlex(ui.warming, false);
        hideMessage();
        // A video file starts from the beginning now that the character is ready.
        if (state.file) Promise.resolve(state.file.video.play()).catch(() => {});
        shareWithDesktopApp(ui.outputVideo);
        setPhase('live');
        post(url('firstFrame', take.id)).then(({ data }) => {
            if (data?.ended && isCurrent(take)) endTake(take, null, data);
        }).catch(() => {});
    }

    /** Updates the timer, warns near the end and stops cleanly at zero. */
    function tick(take) {
        if (!isCurrent(take)) return;
        const remaining = take.reserved - (performance.now() - take.connectedAt) / 1000;
        if (remaining <= 0) {
            endTake(take, 'time_up');
            return;
        }
        ui.timeLeft.textContent = `${formatClock(Math.ceil(remaining))} left`;
        if (remaining <= config.warningSeconds && !take.warned) {
            take.warned = true;
            const more = take.reserved >= config.holdMaxSeconds && state.availableSeconds > take.reserved
                ? `Sessions last up to ${formatDuration(config.holdMaxSeconds)}: press Go live again to continue.`
                : 'Buy more credits to keep going next time.';
            showMessage(`${config.warningSeconds} seconds left. ${more}`, 'warning');
        }
        render();
    }

    async function heartbeat(take) {
        if (!isCurrent(take)) return;
        const { data } = await post(url('heartbeat', take.id)).catch(() => ({ data: null }));
        if (data?.ended && isCurrent(take)) await endTake(take, null, data);
    }

    /** Fully close a take's Decart connection and its copy of the camera feed. */
    function closeConnection(take) {
        try {
            take.realtime?.disconnect();
        } catch {
            // Already disconnected.
        }
        take.realtime = null;
        stopTracks(take.input);
        take.input = null;
    }

    const HEADLINES = {
        user_stop: 'Session ended',
        page_closed: 'Session ended',
        time_up: 'Time\'s up',
        video_ended: 'Video finished',
        connection_lost: 'Connection lost',
        session_ended: 'Session ended',
    };

    /**
     * The one way a take ends: Stop, Cancel, time up, the video finishing, the connection
     * dropping, Decart ending it, no first frame, an error, or the server saying it's over.
     * With a reason it tells the server to settle (never for a take the server never
     * started). Afterwards the page is back on "Go live" (camera still on), "Turn on
     * camera" (camera lost) or "Buy credits" (balance too low).
     */
    async function endTake(take, reason, serverState = null, message = null, { kind = 'info', helpLink = false, buyLink = false, headline = null } = {}) {
        if (!isCurrent(take)) return;
        take.ended = true;
        setPhase('stopping');

        clearTimers();
        finishRecording(); // a recording in progress is finished and downloaded
        shareWithDesktopApp(null);
        closeConnection(take);

        let settled = serverState;
        if (reason && take.id) {
            const response = await withTimeout(post(url('stop', take.id), { reason }), 10000).catch(() => null);
            settled = response?.data ?? null;
        }

        // Back to the starting point: the Character panel is empty again.
        state.take = null;
        ui.outputVideo.srcObject = null;
        showFlex(ui.warming, false);
        show(ui.outputPlaceholder, true);
        if (state.file) {
            state.file.video.pause();
            state.file.video.currentTime = 0;
        }
        if (!sourceAlive()) stopSource();
        setAvailable(settled?.available_credits, take.creditsPerSecond);
        setPhase(sourceAlive() ? 'ready' : 'off');

        if (take.id || settled) {
            showMessage(endSummary(settled, reason, message, headline), kind, { helpLink, buyLink: buyLink || !canAfford() });
        } else if (message) {
            showMessage(message, kind, { helpLink, buyLink: buyLink || !canAfford() });
        }
    }

    /** One short line, "Session ended · 42 sec used", then any advice. */
    function endSummary(settled, reason, message, headline) {
        const endReason = settled?.end_reason ?? reason ?? '';
        // Ended by our server because the live service was switched over.
        if (endReason === 'restarted') {
            return `Your live session was restarted. Please press Go live again.${settled?.billed_seconds > 0 ? ` (${formatDuration(settled.billed_seconds)} used.)` : ''}`;
        }
        const title = headline
            ?? (endReason.includes('no_frame') ? 'The live session didn\'t start properly' : (HEADLINES[endReason] ?? 'Session ended'));

        let used;
        if (!settled) used = 'your balance will update shortly';
        else if (settled.billed_seconds > 0) used = `${formatDuration(settled.billed_seconds)} used`;
        else used = 'no charge';

        return `${title} · ${used}.${message ? ` ${message}` : ''}`;
    }

    // ---------------------------------------------------------------------
    // 5. Recording (in the browser; downloaded when stopped)
    // ---------------------------------------------------------------------

    function pickRecorderType(withAudio) {
        const candidates = withAudio
            ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']
            : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
        return candidates.find((type) => MediaRecorder.isTypeSupported?.(type));
    }

    /**
     * Watermark: draw each frame of the transformed video onto a hidden canvas,
     * write the label on top, and record the canvas instead of the raw video.
     * The live view on screen is not changed.
     */
    function watermarkedTrack(text) {
        const video = ui.outputVideo;
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth || 1280;
        canvas.height = video.videoHeight || 720;
        const ctx = canvas.getContext('2d');
        const fontSize = Math.max(14, Math.round(canvas.height * 0.035));
        const margin = Math.round(fontSize * 0.8);
        let running = true;

        const draw = () => {
            if (!running) return;
            if (video.readyState >= 2) {
                ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
                ctx.font = `600 ${fontSize}px system-ui, sans-serif`;
                ctx.textAlign = 'right';
                ctx.textBaseline = 'bottom';
                ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
                ctx.shadowBlur = 4;
                ctx.fillStyle = 'rgba(255, 255, 255, 0.6)';
                ctx.fillText(text, canvas.width - margin, canvas.height - margin);
                ctx.shadowBlur = 0;
            }
            if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(draw);
            else requestAnimationFrame(draw);
        };
        draw();

        const stream = canvas.captureStream(30);
        return { track: stream.getVideoTracks()[0], stop: () => { running = false; stopTracks(stream); } };
    }

    /** The sound to record, or null: the microphone (camera) or the video's own sound (video file). */
    function recordingAudioTrack(stopParts) {
        if (!ui.soundToggle.checked) return null;
        if (state.file) return fileAudio()?.output.stream.getAudioTracks()[0] ?? null;
        if (!state.mic) return null;

        // Delay the microphone to match the character, which is about a second behind.
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return state.mic.getAudioTracks()[0] ?? null;
        const ctx = new AudioCtx();
        const delay = ctx.createDelay(5);
        delay.delayTime.value = AUDIO_DELAY_SECONDS;
        const output = ctx.createMediaStreamDestination();
        ctx.createMediaStreamSource(state.mic).connect(delay);
        delay.connect(output);
        stopParts.push(() => ctx.close().catch(() => {}));
        return output.stream.getAudioTracks()[0] ?? null;
    }

    function download(blob, type) {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        const brandFileName = (config.brandName || 'FlipFaces')
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'recording';
        link.download = `${brandFileName}-${new Date().toISOString().replace(/[:.]/g, '-')}.${type.includes('mp4') ? 'mp4' : 'webm'}`;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 5000);
    }

    function startRecording() {
        const take = state.take;
        if (!isCurrent(take) || !take.outputStream || state.recording) return;
        const stopParts = [];

        let videoTrack = take.outputStream.getVideoTracks()[0];
        if (take.watermark) {
            const watermark = watermarkedTrack(take.watermark);
            videoTrack = watermark.track;
            stopParts.push(watermark.stop);
        }
        const audioTrack = recordingAudioTrack(stopParts);
        const source = new MediaStream([videoTrack, ...(audioTrack ? [audioTrack] : [])]);
        const mimeType = pickRecorderType(!!audioTrack);
        const recorder = mimeType ? new MediaRecorder(source, { mimeType }) : new MediaRecorder(source);

        // Each recording keeps its own pieces, so one finishing never mixes with the next.
        const chunks = [];
        recorder.ondataavailable = (event) => {
            if (event.data.size > 0) chunks.push(event.data);
        };
        recorder.onstop = () => {
            const type = recorder.mimeType || 'video/webm';
            const blob = new Blob(chunks, { type });
            if (blob.size > 0) download(blob, type);
        };
        recorder.start(1000);

        const startedAt = performance.now();
        const showTime = () => {
            ui.recordTime.textContent = formatClock((performance.now() - startedAt) / 1000);
        };
        showTime();
        state.recording = { recorder, stopParts, timer: setInterval(showTime, 250) };
        ui.recordLabel.textContent = 'Stop recording';
        show(ui.recordTime, true);
        ui.recordDot?.classList.add('animate-pulse');
        show(ui.recordingBadge, true);
        render();
    }

    /** Stop recording (if recording): the file downloads straight away. */
    function finishRecording() {
        const recording = state.recording;
        if (!recording) return;
        state.recording = null;
        clearInterval(recording.timer);
        if (recording.recorder.state !== 'inactive') recording.recorder.stop();
        // Stop the extra parts once the recorder has collected its last data.
        setTimeout(() => recording.stopParts.forEach((stop) => stop()), 500);
        ui.recordLabel.textContent = 'Record';
        ui.recordTime.textContent = '';
        show(ui.recordTime, false);
        ui.recordDot?.classList.remove('animate-pulse');
        show(ui.recordingBadge, false);
        render();
    }

    ui.recordButton.addEventListener('click', () => {
        if (state.recording) finishRecording();
        else startRecording();
    });

    // The microphone is only asked for when "Include sound" is switched on (camera only:
    // a video file's own sound is used instead).
    ui.soundToggle.addEventListener('change', async () => {
        if (!ui.soundToggle.checked) {
            stopTracks(state.mic);
            state.mic = null;
            return;
        }
        if (state.source === 'file') return;
        try {
            state.mic = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        } catch {
            ui.soundToggle.checked = false;
            showMessage('Your microphone is blocked, so recordings will have no sound. Allow the microphone in the address bar to include sound.', 'warning');
        }
    });

    // ---------------------------------------------------------------------
    // 6. Streaming window: a pop-up showing only the transformed video, for OBS.
    //    It's opened from this tab (same website), so it can show this tab's
    //    live video stream directly: no second Decart session, no extra cost.
    //    The pop-up asks for the stream through window.opener.zaraStudioStream().
    // ---------------------------------------------------------------------

    window.zaraStudioStream = () => (isCurrent(state.take) && state.take.gotFirstFrame && state.take.outputStream) || null;

    // Inside the desktop app there's no Streaming switch: the live picture always goes
    // to its virtual camera (section 7), so these are missing and nothing is set up.
    ui.streamingToggle?.addEventListener('change', () => {
        showFlex(ui.streamingRow, ui.streamingToggle.checked);
    });

    ui.streamOpen?.addEventListener('click', () => {
        // No "noopener": the pop-up needs window.opener to reach this tab's video.
        const popup = window.open(config.urls.streamWindow, 'zaraface-stream', 'popup=yes,width=960,height=540');
        if (!popup) {
            showMessage('Your browser blocked the streaming window. Allow pop-ups for this site (the icon at the right of the address bar), then try again.', 'warning');
            return;
        }
        popup.focus();
    });

    // ---------------------------------------------------------------------
    // 7. ZaraFace desktop app: its window adds window.zaraDesktop, which sends
    //    the live picture to its virtual camera ("ZaraFace Camera") for Zoom,
    //    Meet, WhatsApp... In a normal browser it doesn't exist and nothing changes.
    //    Only the transformed output is shared, from the first transformed frame
    //    until the take ends; null tells the app to show its idle screen.
    // ---------------------------------------------------------------------

    function shareWithDesktopApp(video) {
        try {
            (window.flipfacesDesktop || window.zaraDesktop)?.setOutput?.(video);
        } catch (error) {
            logProblem('[studio] desktop app', error);
        }
    }

    // ---------------------------------------------------------------------
    // 8. Leaving the page: end the take cleanly where possible
    // ---------------------------------------------------------------------

    window.addEventListener('pagehide', () => {
        finishRecording();
        shareWithDesktopApp(null);
        const take = state.take;
        if (isCurrent(take)) {
            take.ended = true;
            if (take.id) {
                const body = new FormData();
                body.append('_token', csrfToken);
                body.append('reason', 'page_closed');
                navigator.sendBeacon?.(url('stop', take.id), body);
            }
            closeConnection(take);
        }
        stopTracks(state.camera);
        state.file?.stop();
        stopTracks(state.mic);
    });

    window.addEventListener('beforeunload', (event) => {
        if (isCurrent(state.take)) {
            // Ask "Leave site?" so a live session isn't closed by accident.
            event.preventDefault();
        }
    });

    // Start with the first sample character picked.
    if (ui.characters.length) selectSample(ui.characters[0]);
    render();

    return { state };
}

const studioRoot = document.getElementById('studio');

if (studioRoot) {
    initStudio(studioRoot);
}
