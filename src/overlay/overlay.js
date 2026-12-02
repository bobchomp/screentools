'use strict';

const stage = document.getElementById('stage');
let currentUrls = [];
let pendingReveal = null;

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.overlay.escape();
});

function pngUrl(bytes) {
  return URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
}

async function buildLayer(payload) {
  const layer = document.createElement('div');
  layer.className = 'layer';
  if (payload.mode === 'blank') return { layer, urls: [] };

  const img = document.createElement('img');
  img.alt = '';
  const urls = [];
  if (payload.mode === 'freeze') {
    const url = pngUrl(payload.frame);
    urls.push(url);
    img.src = url;
    img.className = 'frozen';
  } else {
    img.src = payload.url;
    img.className = payload.fit === 'fill' ? 'fill' : 'fit';
  }
  try {
    await img.decode();
  } catch {
    // Show the black layer rather than nothing if the image can't be decoded.
  }
  layer.appendChild(img);
  return { layer, urls };
}

// Snapshot of the live screen, shown first so the takeover can fade in from it.
async function buildSnapshot(bytes) {
  const layer = document.createElement('div');
  layer.className = 'layer';
  const img = document.createElement('img');
  img.alt = '';
  img.className = 'frozen';
  const url = pngUrl(bytes);
  img.src = url;
  try {
    await img.decode();
  } catch {}
  layer.appendChild(img);
  return { layer, url };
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

window.overlay.onReveal(() => {
  if (pendingReveal) {
    const start = pendingReveal;
    pendingReveal = null;
    start();
  }
});

window.overlay.onRender(async (payload) => {
  const { layer, urls } = await buildLayer(payload);
  const oldLayers = [...stage.children];
  const oldUrls = currentUrls;
  currentUrls = urls;

  if (payload.from) {
    // First appearance with fade: paint the snapshot now (looks exactly like the live
    // screen), then fade to the takeover once the window is on screen ("reveal").
    const snap = await buildSnapshot(payload.from);
    settle(oldLayers, oldUrls);
    stage.appendChild(snap.layer);
    pendingReveal = fadeIn(layer, () => settle([snap.layer], [snap.url]));
  } else if (payload.fade && oldLayers.length) {
    fadeIn(layer, () => settle(oldLayers, oldUrls))();
  } else {
    stage.appendChild(layer);
    settle(oldLayers, oldUrls);
  }
  // Wait a frame so the new content is actually painted before the window is shown.
  requestAnimationFrame(() => requestAnimationFrame(() => window.overlay.rendered(payload.requestId)));
});
