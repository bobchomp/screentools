'use strict';

const stage = document.getElementById('stage');
let currentUrl = null;

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.overlay.escape();
});

async function buildLayer(payload) {
  const layer = document.createElement('div');
  layer.className = 'layer';
  if (payload.mode === 'blank') return { layer, url: null };

  const img = document.createElement('img');
  img.alt = '';
  let url = null;
  if (payload.mode === 'freeze') {
    url = URL.createObjectURL(new Blob([payload.frame], { type: 'image/png' }));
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
  return { layer, url };
}

window.overlay.onRender(async (payload) => {
  const { layer, url } = await buildLayer(payload);
  const old = [...stage.children];
  const oldUrl = currentUrl;
  currentUrl = url;

  const cleanup = () => {
    old.forEach((el) => el.remove());
    if (oldUrl) URL.revokeObjectURL(oldUrl);
  };

  if (payload.fade && old.length) {
    layer.classList.add('fade', 'entering');
    stage.appendChild(layer);
    layer.getBoundingClientRect(); // commit the starting opacity before transitioning
    layer.classList.remove('entering');
    setTimeout(cleanup, 300);
  } else {
    stage.appendChild(layer);
    cleanup();
  }
  // Wait a frame so the new content is actually painted before the window is shown.
  requestAnimationFrame(() => requestAnimationFrame(() => window.overlay.rendered(payload.requestId)));
});
