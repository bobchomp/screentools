'use strict';

const stage = document.getElementById('stage');
const CAPTURE_TIMEOUT_MS = 3000;
let currentUrls = [];
let pendingReveal = null;

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.overlay.escape();
});

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('Capture timed out')), ms))]);
}

// Grab one frame of the live screen into a canvas. Only this screen is captured, and the
// window is still hidden, so it isn't in the picture.
async function grabScreen({ sourceId, width, height }) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: sourceId,
        minWidth: width,
        maxWidth: width,
        minHeight: height,
        maxHeight: height,
      },
    },
  });
  try {
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = stream;
    await video.play(); // resolves once the first (current) frame is available
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth || width;
    canvas.height = video.videoHeight || height;
    canvas.getContext('2d', { alpha: false }).drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    stream.getTracks().forEach((t) => t.stop());
  }
}

function pngUrl(bytes) {
  return URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
}

function layerWith(child) {
  const layer = document.createElement('div');
  layer.className = 'layer';
  if (child) layer.appendChild(child);
  return layer;
}

function canvasLayer(canvas) {
  canvas.className = 'frozen';
  return layerWith(canvas);
}

async function imageLayer(src, className) {
  const img = document.createElement('img');
  img.alt = '';
  img.className = className;
  img.src = src;
  try {
    await img.decode();
  } catch {
    // Show the black layer rather than nothing if the image can't be decoded.
  }
  return { layer: layerWith(img), img };
}

// Small JPEG of the frozen picture for the control window's Freeze tile.
function previewOf(source, w, h) {
  const width = 360;
  const height = Math.max(1, Math.round((h / w) * width));
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  c.getContext('2d').drawImage(source, 0, 0, width, height);
  return c.toDataURL('image/jpeg', 0.85);
}

function settle(oldLayers, oldUrls) {
  oldLayers.forEach((el) => el.remove());
  oldUrls.forEach((u) => URL.revokeObjectURL(u));
}

function fadeIn(layer, after) {
  layer.classList.add('fade', 'entering');
  stage.appendChild(layer);
  layer.getBoundingClientRect(); // commit the starting opacity before transitioning
  return () => {
    layer.classList.remove('entering');
    setTimeout(after, 300);
  };
}

// Reply once the new content has actually been painted, so the window is shown with it.
function reply(requestId, info) {
  requestAnimationFrame(() => requestAnimationFrame(() => window.overlay.rendered(requestId, info)));
}

window.overlay.onReveal(() => {
  if (pendingReveal) {
    const start = pendingReveal;
    pendingReveal = null;
    start();
  }
});

async function renderFreeze(payload, oldLayers, oldUrls) {
  let layer = null;
  let preview = null;
  let capturedAt = null;
  let error = null;

  if (payload.capture) {
    try {
      const canvas = await withTimeout(grabScreen(payload.capture), CAPTURE_TIMEOUT_MS);
      capturedAt = performance.now();
      layer = canvasLayer(canvas);
      preview = () => previewOf(canvas, canvas.width, canvas.height);
    } catch (err) {
      error = err.message;
    }
  } else if (payload.frame) {
    // Fallback picture sent by the main process.
    const url = pngUrl(payload.frame);
    ({ layer } = await imageLayer(url, 'frozen'));
    currentUrls = [url];
  }

  if (!layer) return { captured: false, error };

  stage.appendChild(layer);
  settle(oldLayers, oldUrls);
  return {
    captured: true,
    preview: preview ? preview() : null,
    capturedAt,
  };
}

window.overlay.onRender(async (payload) => {
  const oldLayers = [...stage.children];
  const oldUrls = currentUrls;
  currentUrls = [];

  if (payload.mode === 'freeze') {
    const info = await renderFreeze(payload, oldLayers, oldUrls);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (info.capturedAt != null) info.msSinceCapture = Math.round(performance.now() - info.capturedAt);
        delete info.capturedAt;
        window.overlay.rendered(payload.requestId, info);
      })
    );
    return;
  }

  // Blank or image: build the takeover first, so the only thing left after capturing is showing it.
  let layer;
  if (payload.mode === 'blank') {
    layer = layerWith(null);
  } else {
    ({ layer } = await imageLayer(payload.url, payload.fit === 'fill' ? 'fill' : 'fit'));
  }

  if (payload.fadeFromLive && payload.capture) {
    let snapshot = null;
    try {
      snapshot = await withTimeout(grabScreen(payload.capture), CAPTURE_TIMEOUT_MS);
    } catch {
      snapshot = null; // no picture of the live screen: just appear
    }
    if (snapshot) {
      // Show the live picture first (looks exactly like the screen), then fade to the takeover
      // once the window is on screen ("reveal").
      const base = canvasLayer(snapshot);
      settle(oldLayers, oldUrls);
      stage.appendChild(base);
      pendingReveal = fadeIn(layer, () => settle([base], []));
      reply(payload.requestId, { reveal: true });
      return;
    }
  }

  if (payload.fade && oldLayers.length) {
    fadeIn(layer, () => settle(oldLayers, oldUrls))();
  } else {
    stage.appendChild(layer);
    settle(oldLayers, oldUrls);
  }
  reply(payload.requestId, {});
});
