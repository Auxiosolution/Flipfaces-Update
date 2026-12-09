/**
 * Small fixes for the "Download for Windows" buttons (x-desktop-download and the
 * Home card). The server picks the version from the User-Agent; two things only
 * the browser can tell:
 *  - iPads say they're Macs. A Mac has no touch screen, so a "Mac" with touch
 *    points gets the phone/tablet version instead.
 *  - Inside the FlipFaces desktop app (window.zaraDesktop), what the app doesn't
 *    need is removed ([data-hide-in-desktop-app]: the Home card about getting the
 *    app, the Download link, the Studio's Streaming switch, the full footer) and
 *    the app's own bits are shown ([data-show-in-desktop-app]: the one-line
 *    footer). The server already does this from the app's User-Agent; this
 *    covers anything that slips through.
 */
export function applyDeviceRules(doc = document, win = window) {
    if ((win.navigator?.maxTouchPoints ?? 0) > 1) {
        doc.querySelectorAll('[data-platform="mac"]').forEach((element) => {
            const tablet = element.querySelector(':scope > [data-variant="mobile"]');
            if (!tablet) return;
            element.querySelectorAll(':scope > [data-variant]').forEach((variant) => {
                variant.hidden = variant !== tablet;
            });
            element.dataset.platform = 'mobile';
        });
    }

    if (win.flipfacesDesktop || win.zaraDesktop) {
        doc.querySelectorAll('[data-hide-in-desktop-app]').forEach((element) => element.remove());
        doc.querySelectorAll('[data-show-in-desktop-app]').forEach((element) => {
            element.hidden = false;
        });
    }
}

if (typeof document !== 'undefined') {
    applyDeviceRules();
}
