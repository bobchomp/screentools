'use strict';

const stage = document.getElementById('stage');
let currentUrls = [];
let pendingReveal = null;

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.overlay.escape();
});

// Draw the screen picture sent by the main process (raw BGRA pixels) into a canvas.
function pictureCanvas({ width, height, data }) {
  let bytes = data;
  if (bytes.byteOffset % 4) bytes = bytes.slice(); // Uint32Array needs 4-byte alignment
  const px = new Uint32Array(bytes.buffer, bytes.byteOffset, width * height);
  // BGRA -> RGBA, fully opaque.
  for (let i = 0; i < px.length; i++) {
    const v = px[i];
    px[i] = 0xff000000 | (v & 0x0000ff00) | ((v & 0xff) << 16) | ((v >>> 16) & 0xff);
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const rgba = new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, width * height * 4);
  canvas.getContext('2d', { alpha: false }).putImageData(new ImageData(rgba, width, height), 0, 0);
  return canvas;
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

window.overlay.onRender(async (payload) => {
  const oldLayers = [...stage.children];
  const oldUrls = currentUrls;
  currentUrls = [];

  if (payload.mode === 'noop') {
    reply(payload.requestId, {});
    return;
  }
  if (payload.mode === 'freeze') {
    stage.appendChild(canvasLayer(pictureCanvas(payload.picture)));
    settle(oldLayers, oldUrls);
    reply(payload.requestId, {});
    return;
  }

  // Blank or image: build the takeover first, so the only thing left after capturing is showing it.
  let layer;
  if (payload.mode === 'blank') {
    layer = layerWith(null);
  } else {
    ({ layer } = await imageLayer(payload.url, payload.fit === 'fill' ? 'fill' : 'fit'));
  }

  if (payload.fadeFromLive && payload.picture) {
    // Show the picture of the live screen first (looks exactly like the screen), then fade to
    // the takeover once the window is on screen ("reveal").
    const base = canvasLayer(pictureCanvas(payload.picture));
    settle(oldLayers, oldUrls);
    stage.appendChild(base);
    pendingReveal = fadeIn(layer, () => settle([base], []));
    reply(payload.requestId, { reveal: true });
    return;
  }

  if (payload.fade && oldLayers.length) {
    fadeIn(layer, () => settle(oldLayers, oldUrls))();
  } else {
    stage.appendChild(layer);
    settle(oldLayers, oldUrls);
  }
  reply(payload.requestId, {});
});
