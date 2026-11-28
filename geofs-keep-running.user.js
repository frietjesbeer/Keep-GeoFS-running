// ==UserScript==
// @name         GeoFS Keep Running
// @namespace    geofs-keep-running
// @version      1.0.0
// @description  Keeps GeoFS simulating when its tab is in the background. Works with GeoFS 3.9 and 4.0.
// @match        https://*.geo-fs.com/geofs.php*
// @match        https://*.geofs.com/geofs.php*
// @run-at       document-idle
// @grant        none
// @license      MIT
// ==/UserScript==

// Install with Tampermonkey/Violentmonkey, or paste into the browser console.
//
// Console commands:
//   __gfsBg.ticks        number of frames rendered while the tab was hidden (for testing)
//   __gfsBg.errors       number of failed background frames
//   __gfsBg.setRate(ms)  change the background tick interval (default 50 ms = 20 Hz)
//   __gfsBg.stop()       undo everything

(function () {
  'use strict';

  const LOG = '[GeoFS Keep Running]';
  const DEFAULT_TICK_MS = 50; // 20 Hz in the background; lower = smoother but more CPU/GPU
  const MIN_TICK_MS = 16;
  const MAX_CONSECUTIVE_ERRORS = 100;

  const getViewer = () =>
    window.geofs && window.geofs.api && window.geofs.api.viewer ? window.geofs.api.viewer : null;

  const wait = setInterval(() => {
    if (getViewer()) {
      clearInterval(wait);
      start();
    }
  }, 500);

  // Render one frame. Viewer.render() ticks the Cesium clock and renders the scene,
  // which also runs GeoFS's per-frame simulation callbacks. Fallbacks cover builds
  // where the viewer object is shaped differently.
  function renderFrame() {
    const v = getViewer(); // re-read every tick in case GeoFS recreates the viewer
    if (!v || (typeof v.isDestroyed === 'function' && v.isDestroyed())) return false;

    if (typeof v.render === 'function') {
      v.render();
    } else if (v.cesiumWidget && typeof v.cesiumWidget.render === 'function') {
      v.cesiumWidget.render();
    } else if (v.scene && v.clock && typeof v.scene.render === 'function') {
      v.scene.render(v.clock.tick());
    } else {
      return false;
    }
    return true;
  }

  function start() {
    if (window.__gfsBg && typeof window.__gfsBg.stop === 'function') window.__gfsBg.stop();

    // Grab the browser's real visibility getter before we override it on the document.
    const hiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
    const nativeHidden = hiddenDesc && hiddenDesc.get;
    const realHidden = () => {
      try {
        return nativeHidden ? nativeHidden.call(document) : false;
      } catch (e) {
        return false;
      }
    };

    // 1. Make the page believe it is always visible.
    const props = {
      hidden: false,
      visibilityState: 'visible',
      webkitHidden: false,
      webkitVisibilityState: 'visible',
    };
    const overridden = [];
    for (const k in props) {
      try {
        Object.defineProperty(document, k, { configurable: true, get: () => props[k] });
        overridden.push(k);
      } catch (e) {}
    }

    // visibilitychange travels window -> document, so block it in the window's
    // capture phase; a document-level listener runs too late to stop window listeners.
    const block = e => e.stopImmediatePropagation();
    const blockedEvents = ['visibilitychange', 'webkitvisibilitychange'];
    for (const type of blockedEvents) window.addEventListener(type, block, true);

    // 2. Browsers pause requestAnimationFrame in hidden tabs. A Worker timer is
    //    throttled far less, so it drives the render (and the sim tick) itself
    //    while the tab is really hidden.
    const api = { ticks: 0, errors: 0, rate: DEFAULT_TICK_MS };
    let consecutiveErrors = 0;
    let warned = false;

    const onTick = () => {
      if (!realHidden() || consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) return;
      try {
        if (renderFrame()) {
          api.ticks++;
          consecutiveErrors = 0;
        }
      } catch (e) {
        api.errors++;
        consecutiveErrors++;
        if (!warned) {
          warned = true;
          console.warn(LOG, 'Background frame failed:', e);
        }
        if (consecutiveErrors === MAX_CONSECUTIVE_ERRORS) {
          console.warn(LOG, 'Too many errors in a row; pausing background ticks until the tab is visible again.');
        }
      }
    };

    // Reset the error counter whenever the tab becomes visible again (native event,
    // so listen before our blocker would have any effect: we use the real getter).
    const resetErrors = () => {
      if (!realHidden()) consecutiveErrors = 0;
    };
    window.addEventListener('focus', resetErrors);

    let worker, workerUrl, fallback;
    try {
      const src = 'let t;onmessage=e=>{clearInterval(t);t=setInterval(()=>postMessage(0),e.data)}';
      workerUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
      worker = new Worker(workerUrl);
      worker.onmessage = onTick;
      worker.postMessage(api.rate);
    } catch (e) {
      console.warn(LOG, 'Worker blocked, falling back to setInterval (throttled by the browser).');
      worker = null;
      fallback = setInterval(onTick, api.rate);
    }

    // 3. Holding a Web Lock keeps Chrome from freezing the tab.
    let releaseLock;
    if (navigator.locks && typeof navigator.locks.request === 'function') {
      navigator.locks
        .request('geofs-keep-running', () => new Promise(r => { releaseLock = r; }))
        .catch(() => {});
    }

    api.setRate = function (ms) {
      ms = Math.max(MIN_TICK_MS, Number(ms) || DEFAULT_TICK_MS);
      api.rate = ms;
      if (worker) {
        worker.postMessage(ms);
      } else if (fallback) {
        clearInterval(fallback);
        fallback = setInterval(onTick, ms);
      }
      return ms;
    };

    api.stop = function () {
      if (worker) worker.terminate();
      if (workerUrl) URL.revokeObjectURL(workerUrl);
      if (fallback) clearInterval(fallback);
      if (releaseLock) releaseLock();
      window.removeEventListener('focus', resetErrors);
      for (const type of blockedEvents) window.removeEventListener(type, block, true);
      for (const k of overridden) {
        try { delete document[k]; } catch (e) {}
      }
      if (window.__gfsBg === api) delete window.__gfsBg;
      console.log(LOG, 'stopped.');
    };

    window.__gfsBg = api;
    const version = window.geofs && (window.geofs.version || window.geofs.buildVersion);
    console.log(LOG, 'active' + (version ? ' (GeoFS ' + version + ')' : '') + '.');
  }
})();
