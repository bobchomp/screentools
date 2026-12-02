'use strict';

const bridge = window.api;
const $ = (id) => document.getElementById(id);

let state = null;
let busy = false;
let toastTimer = null;
let librarySignature = '';

const MODE = {
  blank: { chip: 'Blanked', sentence: 'is blank' },
  freeze: { chip: 'Frozen', sentence: 'is frozen' },
  image: { chip: 'Showing image', sentence: 'is showing an image' },
};

const FIT_HELP = {
  fit: 'Shows the whole image. Black bars if the shape differs.',
  fill: 'Covers the whole screen. Edges may be cropped.',
};

const SHORTCUT_LABELS = {
  blank: 'Blank selected screen',
  freeze: 'Freeze selected screen',
  image: 'Show image on selected screen',
  restoreAll: 'Restore all screens',
};

const CHECK_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
const CLOSE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17"/></svg>';
const PLUS_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';

// ---------------------------------------------------------------------------
// Helpers

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'html') node.innerHTML = v;
    else node.setAttribute(k, v);
  }
  for (const child of children) node.append(child);
  return node;
}

function selected() {
  return state.displays.find((d) => d.id === state.selectedDisplayId) || state.displays[0];
}

function takeover(id) {
  return state.takeovers[id] || null;
}

function prefs(id) {
  return state.perDisplay[id] || {};
}

function selectedImageId(id) {
  const imageId = prefs(id).imageId;
  return state.images.some((img) => img.id === imageId) ? imageId : null;
}

function fitFor(id) {
  return prefs(id).fit === 'fill' ? 'fill' : 'fit';
}

function screenName(d) {
  return `Screen ${d.number}`;
}

function formatAccel(accel) {
  return accel.replace('Control', 'Ctrl');
}

function toast(message) {
  const node = $('toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (node.hidden = true), 3800);
}

function setLocalPrefs(id, patch) {
  state.perDisplay = { ...state.perDisplay, [id]: { ...prefs(id), ...patch } };
  bridge.setDisplayPrefs(id, patch);
}

// ---------------------------------------------------------------------------
// Confirmation dialog

function confirmDialog({ title, body, ok, showKeys = false }) {
  const dialog = $('confirm-dialog');
  $('confirm-title').textContent = title;
  $('confirm-body').textContent = body;
  $('confirm-ok').textContent = ok;
  dialog.querySelector('.exit-keys').hidden = !showKeys;
  dialog.querySelector('.dialog-icon').hidden = !showKeys;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
  });
}

function confirmOwnScreen(d, kind) {
  const what = {
    blank: { title: 'Blank the screen you’re using?', hide: 'behind a black screen', ok: 'Blank screen' },
    freeze: { title: 'Freeze the screen you’re using?', hide: 'behind the frozen picture', ok: 'Freeze screen' },
    image: { title: 'Show an image on the screen you’re using?', hide: 'behind the image', ok: 'Show image' },
  }[kind];
  return confirmDialog({
    title: what.title,
    body: `Screen Tools is on ${screenName(d)}, so this window will be hidden ${what.hide}. To get it back, use either of these:`,
    ok: what.ok,
    showKeys: true,
  });
}

// ---------------------------------------------------------------------------
// Actions

async function call(promise) {
  busy = true;
  renderActions();
  try {
    const res = await promise;
    if (!res.ok) toast(res.error);
    return res;
  } finally {
    busy = false;
    render();
  }
}

async function runAction(kind, { fromHotkey = false } = {}) {
  const d = selected();
  if (!d || busy) return;
  const current = takeover(d.id);

  if (kind === 'freeze' && current) {
    toast('Restore this screen first, then freeze what’s live.');
    return;
  }
  const imageId = selectedImageId(d.id);
  if (kind === 'image' && !imageId) {
    toast(state.images.length ? 'Choose an image from the library first.' : 'Add an image to the library first.');
    return;
  }
  if (d.id === state.controlDisplayId && !current) {
    if (fromHotkey) await bridge.focusWindow();
    if (!(await confirmOwnScreen(d, kind))) return;
  }

  if (kind === 'blank') await call(bridge.blank(d.id));
  else if (kind === 'freeze') await call(bridge.freeze(d.id));
  else await call(bridge.showImage(d.id, imageId, fitFor(d.id)));
}

function restoreSelected() {
  const d = selected();
  if (d && takeover(d.id)) call(bridge.restore(d.id));
}

// Hotkeys toggle: pressing the same shortcut again gives the screen back.
function onHotkey(action) {
  if (!state || state.update.mandatory) return; // nothing changes while a required update installs
  const d = selected();
  const current = d && takeover(d.id);
  if (current && current.mode === action) {
    restoreSelected();
    return;
  }
  runAction(action, { fromHotkey: true });
}

async function addImages(promise) {
  const res = await promise;
  if (!res.ok) {
    toast(res.error);
    return;
  }
  const { added, skipped } = res.result;
  if (added.length) {
    const d = selected();
    setLocalPrefs(d.id, { imageId: added[added.length - 1].id });
  }
  if (skipped.length) {
    toast(skipped.length === 1 ? `Couldn’t add ${skipped[0].file}: ${skipped[0].reason}` : `${skipped.length} files couldn’t be added.`);
  }
  render();
}

async function removeImage(img) {
  const ok = await confirmDialog({
    title: 'Remove this image?',
    body: `“${img.name}” will be removed from the library. Your original file isn’t affected.`,
    ok: 'Remove',
  });
  if (!ok) return;
  const res = await bridge.removeImage(img.id);
  if (!res.ok) toast(res.error);
}

// ---------------------------------------------------------------------------
// Rendering

function render() {
  if (!state) return;
  renderMap();
  renderMeta();
  renderActions();
  renderLibrary();
  renderRestoreBar();
  renderUpdate();
  if ($('settings-dialog').open) renderSettings();
  renderForcedUpdate();
  maybeShowWhatsNew();
}

function renderMap() {
  const map = $('screen-map');
  const hadFocus = document.activeElement && document.activeElement.classList.contains('screen-tile');
  map.replaceChildren();

  const ds = state.displays;
  if (!ds.length) return;
  const W = map.clientWidth;
  const H = map.clientHeight;
  const pad = 14;
  const minX = Math.min(...ds.map((d) => d.bounds.x));
  const minY = Math.min(...ds.map((d) => d.bounds.y));
  const maxX = Math.max(...ds.map((d) => d.bounds.x + d.bounds.width));
  const maxY = Math.max(...ds.map((d) => d.bounds.y + d.bounds.height));
  const scale = Math.min((W - pad * 2) / (maxX - minX), (H - pad * 2) / (maxY - minY));
  const offX = (W - (maxX - minX) * scale) / 2;
  const offY = (H - (maxY - minY) * scale) / 2;
  const sel = selected();

  for (const d of ds) {
    const t = takeover(d.id);
    const w = d.bounds.width * scale - 6;
    const h = d.bounds.height * scale - 6;
    const tile = el('button', {
      type: 'button',
      role: 'radio',
      class: `screen-tile${t ? ` is-${t.mode}` : ''}${w < 96 || h < 66 ? ' compact' : ''}${w < 64 ? ' tiny' : ''}`,
      'aria-checked': String(d.id === sel.id),
      'aria-label': `${screenName(d)}, ${t ? MODE[t.mode].chip : 'Live'}`,
      'data-id': String(d.id),
      title: d.label ? `${screenName(d)} · ${d.label}` : screenName(d),
    });
    tile.style.left = `${offX + (d.bounds.x - minX) * scale + 3}px`;
    tile.style.top = `${offY + (d.bounds.y - minY) * scale + 3}px`;
    tile.style.width = `${w}px`;
    tile.style.height = `${h}px`;

    if (d.id === state.controlDisplayId && ds.length > 1) tile.append(el('span', { class: 'tile-here', text: 'This window' }));
    tile.append(
      el('span', { class: 'tile-number', text: String(d.number) }),
      el('span', { class: 'tile-res', text: `${d.pixels.width} × ${d.pixels.height}` }),
      el('span', { class: 'tile-state' }, [
        el('span', { class: `dot ${t ? t.mode : ''}` }),
        el('span', { text: t ? MODE[t.mode].chip : 'Live' }),
      ])
    );
    tile.addEventListener('click', () => selectDisplay(d.id));
    map.append(tile);
  }
  if (hadFocus) map.querySelector('[aria-checked="true"]')?.focus();
}

function renderMeta() {
  const d = selected();
  const t = takeover(d.id);
  $('meta-name').textContent = d.label ? `${screenName(d)} · ${d.label}` : screenName(d);
  const detail = [`${d.pixels.width} × ${d.pixels.height}`];
  if (d.primary) detail.push('Main display');
  if (d.id === state.controlDisplayId) detail.push('Screen Tools is here');
  $('meta-detail').textContent = detail.join(' · ');
  const chip = $('meta-status');
  chip.className = `status-chip ${t ? t.mode : ''}`;
  chip.replaceChildren(el('span', { class: `dot ${t ? t.mode : ''}` }), t ? MODE[t.mode].chip : 'Live');
}

const STOP_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17"/></svg>';

// Primary action button, or a "cancel" button (with an ×) while that action is on screen.
function setButton(btn, label, stop) {
  btn.classList.toggle('btn-primary', !stop);
  btn.classList.toggle('btn-stop', stop);
  btn.innerHTML = stop ? STOP_SVG : '';
  btn.append(label);
}

function setActive(card, active) {
  card.classList.toggle('is-active', active);
  card.querySelector('.badge').hidden = !active;
}

function renderActions() {
  if (!state) return;
  const d = selected();
  const t = takeover(d.id);
  const mode = t ? t.mode : null;

  // Blank
  setActive($('card-blank'), mode === 'blank');
  const blankBtn = $('btn-blank');
  setButton(blankBtn, mode === 'blank' ? 'Unblank screen' : 'Blank screen', mode === 'blank');
  blankBtn.disabled = busy;

  // Freeze
  setActive($('card-freeze'), mode === 'freeze');
  const freezeBtn = $('btn-freeze');
  const preview = $('freeze-preview');
  if (mode === 'freeze') {
    setButton(freezeBtn, 'Unfreeze screen', true);
    $('freeze-desc').textContent = 'Holding this picture.';
    preview.hidden = false;
    const img = preview.querySelector('img');
    if (img.src !== t.preview) img.src = t.preview;
  } else {
    setButton(freezeBtn, 'Freeze screen', false);
    $('freeze-desc').textContent = mode ? 'Restore the screen first to freeze what’s live.' : 'Hold what’s showing right now.';
    preview.hidden = true;
  }
  freezeBtn.disabled = busy || (!!mode && mode !== 'freeze');

  // Image
  setActive($('card-image'), mode === 'image');
  const imageId = selectedImageId(d.id);
  const fit = fitFor(d.id);
  for (const btn of document.querySelectorAll('.segmented button')) {
    btn.setAttribute('aria-checked', String(btn.dataset.fit === fit));
  }
  $('fit-help').textContent = FIT_HELP[fit];
  const imageBtn = $('btn-image');
  const showingThis = mode === 'image' && t.imageId === imageId && t.fit === fit;
  if (!state.images.length) imageBtn.textContent = 'Add an image first';
  else if (!imageId) imageBtn.textContent = 'Choose an image';
  else if (mode === 'image') imageBtn.textContent = 'Update screen';
  else imageBtn.textContent = 'Show image';
  imageBtn.disabled = busy || !imageId;
  // While an image is up: "Hide image" cancels it; "Update screen" appears only if the
  // chosen image or fit differs from what's showing.
  imageBtn.hidden = showingThis;
  const stopBtn = $('btn-image-stop');
  setButton(stopBtn, 'Hide image', true);
  stopBtn.hidden = mode !== 'image';
  stopBtn.disabled = busy;

  // Shortcut hints
  for (const kbd of document.querySelectorAll('[data-shortcut]')) {
    const s = state.shortcuts[kbd.dataset.shortcut];
    kbd.textContent = s && s.ok ? formatAccel(s.accel) : '';
  }
}

function renderLibrary() {
  const lib = $('library');
  const d = selected();
  const t = takeover(d.id);
  const empty = state.images.length === 0;
  lib.hidden = empty;
  $('library-empty').hidden = !empty;

  const signature = state.images.map((i) => `${i.id}:${i.name}`).join('|');
  if (signature !== librarySignature) {
    librarySignature = signature;
    lib.replaceChildren();
    for (const img of state.images) {
      const remove = el('button', { type: 'button', class: 'remove', 'aria-label': `Remove ${img.name}`, title: 'Remove from library', html: CLOSE_SVG });
      remove.addEventListener('click', (e) => {
        e.stopPropagation();
        removeImage(img);
      });
      const thumb = el('div', { class: 'thumb', role: 'option', tabindex: '0', title: img.name, 'data-id': img.id, draggable: 'true' }, [
        el('img', { src: img.thumbUrl, alt: img.name, loading: 'lazy', decoding: 'async', draggable: 'false' }),
        el('span', { class: 'check', html: CHECK_SVG }),
        remove,
      ]);
      const choose = () => {
        setLocalPrefs(selected().id, { imageId: img.id });
        render();
      };
      thumb.addEventListener('click', choose);
      thumb.addEventListener('dblclick', () => runAction('image'));
      thumb.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        choose();
        const r = thumb.getBoundingClientRect();
        // Keyboard (context-menu key / Shift+F10) gives 0,0: open the menu by the thumbnail instead.
        const fromKeyboard = e.clientX === 0 && e.clientY === 0;
        openImageMenu(img, fromKeyboard ? r.left + 12 : e.clientX, fromKeyboard ? r.bottom - 8 : e.clientY);
      });
      wireThumbDrag(thumb, img.id);
      thumb.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          choose();
        }
      });
      lib.append(thumb);
    }
    const add = el('button', { type: 'button', class: 'add-tile', 'aria-label': 'Add images', title: 'Add images', html: PLUS_SVG });
    add.addEventListener('click', () => addImages(bridge.chooseImages()));
    lib.append(add);
  }

  const imageId = selectedImageId(d.id);
  for (const thumb of lib.querySelectorAll('.thumb')) {
    const id = thumb.dataset.id;
    thumb.setAttribute('aria-selected', String(id === imageId));
    const live = t && t.mode === 'image' && t.imageId === id;
    let tag = thumb.querySelector('.live-tag');
    if (live && !tag) thumb.append(el('span', { class: 'live-tag', text: 'On screen' }));
    if (!live && tag) tag.remove();
  }
}

// ---------------------------------------------------------------------------
// Library: drag to reorder

const DRAG_TYPE = 'application/x-screen-tools-image';
let draggingId = null;

function clearDropMarks() {
  for (const t of document.querySelectorAll('.thumb.drop-before, .thumb.drop-after')) {
    t.classList.remove('drop-before', 'drop-after');
  }
}

function wireThumbDrag(thumb, id) {
  thumb.addEventListener('dragstart', (e) => {
    draggingId = id;
    e.dataTransfer.setData(DRAG_TYPE, id);
    e.dataTransfer.effectAllowed = 'move';
    closeMenus();
    requestAnimationFrame(() => thumb.classList.add('dragging'));
  });
  thumb.addEventListener('dragend', () => {
    draggingId = null;
    thumb.classList.remove('dragging');
    clearDropMarks();
  });
  thumb.addEventListener('dragover', (e) => {
    if (!draggingId || draggingId === id) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const r = thumb.getBoundingClientRect();
    const after = e.clientX > r.left + r.width / 2;
    clearDropMarks();
    thumb.classList.add(after ? 'drop-after' : 'drop-before');
  });
  thumb.addEventListener('drop', (e) => {
    if (!draggingId) return;
    e.preventDefault();
    e.stopPropagation();
    const after = thumb.classList.contains('drop-after');
    const moving = draggingId;
    clearDropMarks();
    if (moving === id) return;
    const ids = state.images.map((i) => i.id).filter((x) => x !== moving);
    ids.splice(ids.indexOf(id) + (after ? 1 : 0), 0, moving);
    applyOrder(ids);
  });
}

// Reorder straight away in the UI, then save.
function applyOrder(ids) {
  const byId = new Map(state.images.map((i) => [i.id, i]));
  state.images = ids.map((i) => byId.get(i)).filter(Boolean);
  render();
  bridge.reorderImages(ids).then((res) => !res.ok && toast(res.error));
}

function moveImage(img, delta) {
  const ids = state.images.map((i) => i.id);
  const from = ids.indexOf(img.id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= ids.length) return;
  ids.splice(from, 1);
  ids.splice(to, 0, img.id);
  applyOrder(ids);
  requestAnimationFrame(() => document.querySelector(`.thumb[data-id="${img.id}"]`)?.focus());
}

// ---------------------------------------------------------------------------
// Library: right-click menu, rename, sort

let menuImage = null;

function closeMenus() {
  $('image-menu').hidden = true;
  $('sort-menu').hidden = true;
  $('sort-images').setAttribute('aria-expanded', 'false');
  menuImage = null;
}

function openImageMenu(img, x, y) {
  closeMenus();
  menuImage = img;
  const menu = $('image-menu');
  const index = state.images.findIndex((i) => i.id === img.id);
  menu.querySelector('[data-cmd="left"]').disabled = index <= 0;
  menu.querySelector('[data-cmd="right"]').disabled = index >= state.images.length - 1;
  menu.hidden = false;
  // Keep the menu inside the window.
  const w = menu.offsetWidth;
  const h = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - w - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - h - 8))}px`;
  menu.querySelector('button:not(:disabled)').focus();
}

async function renameImage(img) {
  const dialog = $('rename-dialog');
  const input = $('rename-input');
  input.value = img.name;
  dialog.returnValue = '';
  dialog.showModal();
  // Select the name without its extension, like Windows Explorer does.
  const dot = img.name.lastIndexOf('.');
  input.setSelectionRange(0, dot > 0 ? dot : img.name.length);
  const ok = await new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
  });
  const name = input.value.trim();
  if (!ok || !name || name === img.name) return;
  const res = await bridge.renameImage(img.id, name);
  if (!res.ok) toast(res.error);
}

function onImageMenu(cmd) {
  const img = menuImage;
  closeMenus();
  if (!img) return;
  if (cmd === 'show') runAction('image');
  else if (cmd === 'rename') renameImage(img);
  else if (cmd === 'left') moveImage(img, -1);
  else if (cmd === 'right') moveImage(img, 1);
  else if (cmd === 'remove') removeImage(img);
}

const SORT_LABELS = { name: 'name', newest: 'newest first', oldest: 'oldest first' };

async function sortImages(mode) {
  closeMenus();
  const res = await bridge.sortImages(mode);
  toast(res.ok ? `Images sorted by ${SORT_LABELS[mode]}.` : res.error);
}

// ---------------------------------------------------------------------------
// What's new

let whatsNewShown = false;

function showWhatsNew(sections, { afterUpdate }) {
  const body = $('whatsnew-body');
  body.replaceChildren();
  for (const s of sections) {
    const title = s.version === 'Unreleased' ? 'Coming in the next update' : `Version ${s.version}`;
    body.append(
      el('section', { class: 'whatsnew-section' }, [
        el('h3', { text: title }),
        el('ul', {}, s.items.map((item) => el('li', { text: item }))),
      ])
    );
  }
  $('whatsnew-title').textContent = afterUpdate ? 'Screen Tools has been updated' : 'What’s new';
  $('whatsnew-sub').textContent = afterUpdate
    ? `You’re now on version ${state.version}. Here’s what changed.`
    : 'Recent changes to Screen Tools.';
  const dialog = $('whatsnew-dialog');
  dialog.showModal();
  if (afterUpdate) dialog.addEventListener('close', () => bridge.markWhatsNewSeen(), { once: true });
}

// ---------------------------------------------------------------------------
// Required update at launch

function renderForcedUpdate() {
  const u = state.update;
  const dialog = $('update-dialog');
  if (!u.mandatory) {
    if (dialog.open) dialog.close();
    return;
  }
  if (!dialog.open) {
    // Nothing else may sit on top of (or behind) the update.
    closeMenus();
    for (const d of document.querySelectorAll('dialog[open]')) d.close();
    dialog.showModal();
  }

  const bar = $('update-bar');
  const progress = $('update-progress');
  const failed = u.state === 'error';
  $('update-actions').hidden = !failed;
  progress.hidden = failed;
  $('update-percent').hidden = failed;
  $('update-version').textContent = u.version ? `Version ${u.version}` : '';

  if (failed) {
    $('update-title').textContent = 'The update couldn’t finish';
    $('update-body').textContent = `${u.message || 'Something went wrong with the update.'} You can try again, or carry on with this version for now. The update will be required again next time you open Screen Tools.`;
    $('update-retry').disabled = false;
    $('update-skip').disabled = false;
    return;
  }

  $('update-title').textContent = 'Updating Screen Tools';
  if (u.state === 'ready') {
    $('update-body').textContent = 'Installing the update. Screen Tools will close and reopen in a moment.';
    $('update-percent').textContent = 'Installing…';
    progress.classList.add('indeterminate');
    bar.style.width = '100%';
  } else if (u.state === 'downloading') {
    const pct = Math.max(0, Math.min(100, u.percent || 0));
    $('update-body').textContent = 'A new version of Screen Tools is required. It’s downloading now and will install automatically.';
    $('update-percent').textContent = `Downloading… ${pct}%`;
    progress.classList.remove('indeterminate');
    progress.setAttribute('aria-valuenow', String(pct));
    bar.style.width = `${pct}%`;
  } else {
    $('update-body').textContent = 'Checking for the update…';
    $('update-percent').textContent = '';
    progress.classList.add('indeterminate');
    bar.style.width = '35%';
  }
}

function maybeShowWhatsNew() {
  if (state.update.mandatory) return; // the update comes first; notes show after the restart
  if (whatsNewShown || !state.whatsNew || !state.whatsNew.length) return;
  if (document.querySelector('dialog[open]')) return; // try again on the next state update
  whatsNewShown = true;
  showWhatsNew(state.whatsNew, { afterUpdate: true });
}

function renderRestoreBar() {
  const bar = $('restore-bar');
  const active = state.displays.filter((d) => takeover(d.id));
  if (!active.length) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const d = selected();
  const t = takeover(d.id);
  const restoreBtn = $('btn-restore');
  const allBtn = $('btn-restore-all');
  const dot = $('restore-dot');

  if (t) {
    $('restore-label').textContent = `${screenName(d)} ${MODE[t.mode].sentence}`;
    dot.className = `dot ${t.mode}`;
    restoreBtn.textContent = 'Restore screen';
    restoreBtn.onclick = restoreSelected;
    allBtn.hidden = active.length < 2;
    allBtn.textContent = `Restore all (${active.length})`;
  } else if (active.length === 1) {
    const other = active[0];
    const ot = takeover(other.id);
    $('restore-label').textContent = `${screenName(other)} ${MODE[ot.mode].sentence}`;
    dot.className = `dot ${ot.mode}`;
    restoreBtn.textContent = `Restore ${screenName(other)}`;
    restoreBtn.onclick = () => call(bridge.restore(other.id));
    allBtn.hidden = true;
  } else {
    $('restore-label').textContent = `${active.length} screens are taken over`;
    dot.className = 'dot blank';
    restoreBtn.textContent = 'Restore all';
    restoreBtn.onclick = () => call(bridge.restoreAll());
    allBtn.hidden = true;
  }
  restoreBtn.disabled = busy;
}

function renderUpdate() {
  const u = state.update;
  const pill = $('update-pill');
  pill.hidden = u.state !== 'ready' || !!u.mandatory;
  if (u.state === 'ready') pill.title = `Version ${u.version} is ready to install`;
}

function updateStatusText(u) {
  switch (u.state) {
    case 'dev': return 'Running from source, so updates are off.';
    case 'disabled': return 'Updates are turned off for this test run.';
    case 'checking': return 'Checking for updates…';
    case 'up-to-date': return 'You’re up to date.';
    case 'downloading': return `Downloading version ${u.version}… ${u.percent || 0}%`;
    case 'ready': return `Version ${u.version} is ready. Restart to install it.`;
    case 'error': return u.message;
    default: return 'Updates are checked automatically.';
  }
}

function renderSettings() {
  $('set-login').checked = state.settings.openAtLogin;
  $('set-fade').checked = state.settings.fade;
  $('version-label').textContent = `Version ${state.version}`;
  $('update-status').textContent = updateStatusText(state.update);
  $('check-updates').disabled = ['dev', 'disabled', 'checking', 'downloading', 'ready'].includes(state.update.state);

  const list = $('shortcut-list');
  list.replaceChildren();
  for (const [key, label] of Object.entries(SHORTCUT_LABELS)) {
    const s = state.shortcuts[key];
    const keys = el('span', { class: 'keys' }, formatAccel(s.accel).split('+').map((k) => el('kbd', { text: k })));
    const row = el('div', { class: `shortcut-row${s.ok ? '' : ' unavailable'}` }, [
      el('span', {}, [label, ...(s.ok ? [] : [el('span', { class: 'warn', text: 'In use by another app' })])]),
      keys,
    ]);
    list.append(row);
  }
  list.append(
    el('div', { class: 'shortcut-row' }, [
      el('span', { text: 'Restore the screen you’re looking at' }),
      el('span', { class: 'keys' }, [el('kbd', { text: 'Esc' })]),
    ])
  );
}

// ---------------------------------------------------------------------------
// Events

function selectDisplay(id) {
  if (state.selectedDisplayId === id) return;
  state.selectedDisplayId = id;
  bridge.selectDisplay(id);
  render();
}

function wire() {
  $('identify').addEventListener('click', () => bridge.identify());
  // The Blank and Freeze buttons cancel their own action when it's on screen.
  const toggle = (kind) => () => (takeover(selected().id)?.mode === kind ? restoreSelected() : runAction(kind));
  $('btn-blank').addEventListener('click', toggle('blank'));
  $('btn-freeze').addEventListener('click', toggle('freeze'));
  $('btn-image').addEventListener('click', () => runAction('image'));
  $('btn-image-stop').addEventListener('click', restoreSelected);
  $('btn-restore-all').addEventListener('click', () => call(bridge.restoreAll()));
  $('add-image').addEventListener('click', () => addImages(bridge.chooseImages()));
  $('library-empty').addEventListener('click', () => addImages(bridge.chooseImages()));

  for (const btn of document.querySelectorAll('.segmented button')) {
    btn.addEventListener('click', () => {
      setLocalPrefs(selected().id, { fit: btn.dataset.fit });
      render();
    });
  }

  // Drag and drop images onto the Image card.
  const card = $('card-image');
  let depth = 0;
  card.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    depth++;
    card.classList.add('drag-over');
  });
  card.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) card.classList.remove('drag-over');
  });
  card.addEventListener('dragover', (e) => e.preventDefault());
  card.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    card.classList.remove('drag-over');
    if (e.dataTransfer.files.length) addImages(bridge.addImageFiles(e.dataTransfer.files));
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  // Settings
  $('settings-open').addEventListener('click', () => {
    renderSettings();
    $('settings-dialog').showModal();
  });
  $('settings-close').addEventListener('click', () => $('settings-dialog').close());
  $('settings-dialog').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) e.currentTarget.close(); // click on backdrop
  });
  $('set-login').addEventListener('change', (e) => bridge.setSettings({ openAtLogin: e.target.checked }));
  $('set-fade').addEventListener('change', (e) => bridge.setSettings({ fade: e.target.checked }));
  $('open-folder').addEventListener('click', () => bridge.openImageFolder());

  // Help
  $('copy-diagnostics').addEventListener('click', async () => {
    const btn = $('copy-diagnostics');
    const res = await bridge.copyDiagnostics();
    btn.textContent = res.ok ? 'Copied' : 'Couldn’t copy';
    setTimeout(() => (btn.textContent = 'Copy diagnostics'), 2000);
  });
  $('open-logs').addEventListener('click', () => bridge.openLogFolder());
  $('show-whatsnew').addEventListener('click', async () => {
    const res = await bridge.getWhatsNew();
    $('settings-dialog').close();
    if (res.ok && res.result.length) showWhatsNew(res.result, { afterUpdate: false });
    else toast('No release notes yet.');
  });

  // Library: sort menu, right-click menu
  $('sort-images').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('sort-menu');
    const open = menu.hidden;
    closeMenus();
    menu.hidden = !open;
    $('sort-images').setAttribute('aria-expanded', String(open));
    if (open) menu.querySelector('button').focus();
  });
  for (const item of document.querySelectorAll('#sort-menu [data-sort]')) {
    item.addEventListener('click', () => sortImages(item.dataset.sort));
  }
  for (const item of document.querySelectorAll('#image-menu [data-cmd]')) {
    item.addEventListener('click', () => onImageMenu(item.dataset.cmd));
  }
  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('.menu') && !e.target.closest('#sort-images')) closeMenus();
  });
  document.addEventListener('keydown', (e) => {
    const menu = e.target.closest && e.target.closest('.menu');
    if (!menu) return;
    const items = [...menu.querySelectorAll('button:not(:disabled)')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      closeMenus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(i + 1) % items.length].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(i - 1 + items.length) % items.length].focus();
    }
  });
  window.addEventListener('blur', closeMenus);
  $('content-scroll')?.addEventListener('scroll', closeMenus);
  window.addEventListener('resize', closeMenus);
  $('check-updates').addEventListener('click', () => bridge.checkForUpdates());

  // Required update: Esc can't close it; if anything closes it anyway, it comes straight back.
  const updateDialog = $('update-dialog');
  updateDialog.addEventListener('cancel', (e) => e.preventDefault());
  updateDialog.addEventListener('close', () => {
    if (state && state.update.mandatory) requestAnimationFrame(() => renderForcedUpdate());
  });
  $('update-retry').addEventListener('click', () => {
    $('update-retry').disabled = true;
    bridge.retryUpdate();
  });
  $('update-skip').addEventListener('click', () => {
    $('update-skip').disabled = true;
    bridge.skipUpdate();
  });

  $('update-pill').addEventListener('click', async () => {
    if (Object.keys(state.takeovers).length) {
      const ok = await confirmDialog({
        title: 'Restart to update?',
        body: 'Screen Tools will close for a moment to install the update, and every screen will go back to normal.',
        ok: 'Restart now',
      });
      if (!ok) return;
    }
    bridge.installUpdate();
  });

  // Number keys pick a screen.
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey || document.querySelector('dialog[open]')) return;
    const n = Number(e.key);
    if (n >= 1 && n <= 9) {
      const d = state.displays.find((x) => x.number === n);
      if (d) selectDisplay(d.id);
    }
  });

  new ResizeObserver(() => state && renderMap()).observe($('screen-map'));

  bridge.onState((next) => {
    state = next;
    render();
  });
  bridge.onHotkey(onHotkey);
}

// Anything that goes wrong in the window ends up in the log file too.
window.addEventListener('error', (e) => bridge.logError(`${e.message} (${e.filename}:${e.lineno})`));
window.addEventListener('unhandledrejection', (e) => bridge.logError(`Unhandled: ${e.reason && (e.reason.stack || e.reason)}`));

wire();
bridge.getState().then((initial) => {
  state = initial;
  render();
});
