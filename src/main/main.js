'use strict';

const path = require('path');
const { pathToFileURL } = require('url');
const {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  net,
  protocol,
  screen,
  shell,
} = require('electron');

const { Store } = require('./store');
const { Library } = require('./library');
const { Overlays, captureDisplay } = require('./overlays');
const { Updater } = require('./updater');

const APP_ID = 'com.screentools.app';
const ICON = path.join(__dirname, '..', 'renderer', 'icon.png');

// Hotkeys. B / F / I toggle the action on the selected screen; R restores every screen (panic key).
const SHORTCUTS = {
  blank: 'Control+Alt+B',
  freeze: 'Control+Alt+F',
  image: 'Control+Alt+I',
  restoreAll: 'Control+Alt+R',
};

protocol.registerSchemesAsPrivileged([
  { scheme: 'st-image', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  app.whenReady().then(start);
}

let mainWindow = null;
let store;
let library;
let overlays;
let updater;
let shortcutStatus = {};
let identifyWindows = [];

// ---------------------------------------------------------------------------
// Displays

function sortedDisplays() {
  return screen
    .getAllDisplays()
    .slice()
    .sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y);
}

function findDisplay(id) {
  return screen.getAllDisplays().find((d) => d.id === id) || null;
}

function describeDisplays() {
  const primaryId = screen.getPrimaryDisplay().id;
  return sortedDisplays().map((d, i) => ({
    id: d.id,
    number: i + 1,
    label: d.label || '',
    bounds: d.bounds,
    pixels: {
      width: Math.round(d.size.width * d.scaleFactor),
      height: Math.round(d.size.height * d.scaleFactor),
    },
    primary: d.id === primaryId,
  }));
}

function controlDisplayId() {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  return screen.getDisplayMatching(mainWindow.getBounds()).id;
}

// Keep the remembered selection valid; by default pick a screen other than the one we're on.
function selectedDisplayId() {
  const displays = sortedDisplays();
  const saved = store.get('selectedDisplayId');
  if (displays.some((d) => d.id === saved)) return saved;
  const control = controlDisplayId();
  const other = displays.find((d) => d.id !== control);
  return (other || displays[0]).id;
}

// ---------------------------------------------------------------------------
// State sent to the UI

function buildState() {
  const takeovers = {};
  for (const id of overlays.activeIds()) takeovers[id] = overlays.stateOf(id);
  return {
    displays: describeDisplays(),
    controlDisplayId: controlDisplayId(),
    selectedDisplayId: selectedDisplayId(),
    takeovers,
    images: library.list().map((img) => ({
      id: img.id,
      name: img.name,
      thumbUrl: library.url(img.thumb),
    })),
    perDisplay: store.get('perDisplay'),
    settings: {
      fade: store.get('fade'),
      openAtLogin: app.getLoginItemSettings().openAtLogin,
    },
    shortcuts: Object.fromEntries(
      Object.entries(SHORTCUTS).map(([k, accel]) => [k, { accel, ok: shortcutStatus[k] !== false }])
    ),
    version: app.getVersion(),
    update: updater.status,
    platform: process.platform,
  };
}

let broadcastQueued = false;
function broadcast() {
  if (broadcastQueued) return;
  broadcastQueued = true;
  setImmediate(() => {
    broadcastQueued = false;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('state', buildState());
  });
}

// ---------------------------------------------------------------------------
// Actions

function requireDisplay(id) {
  const display = findDisplay(id);
  if (!display) throw new Error('That screen is no longer connected.');
  return display;
}

function rememberForDisplay(id, prefs) {
  const perDisplay = { ...store.get('perDisplay') };
  perDisplay[id] = { ...(perDisplay[id] || {}), ...prefs };
  store.set('perDisplay', perDisplay);
}

const actions = {
  async blank(id) {
    const display = requireDisplay(id);
    await overlays.apply(display, { mode: 'blank' }, { mode: 'blank' }, { fade: store.get('fade') });
  },

  async freeze(id) {
    const display = requireDisplay(id);
    if (overlays.stateOf(id)) throw new Error('Restore this screen first, then freeze what is live.');
    const frame = await captureDisplay(display);
    const preview = frame.resize({ width: 360, quality: 'good' }).toDataURL();
    await overlays.apply(
      display,
      { mode: 'freeze', frame: frame.toPNG() },
      { mode: 'freeze', preview },
      { fade: store.get('fade') }
    );
  },

  async image(id, imageId, fit) {
    const display = requireDisplay(id);
    const entry = library.get(imageId);
    if (!entry) throw new Error('Choose an image from the library first.');
    const safeFit = fit === 'fill' ? 'fill' : 'fit';
    rememberForDisplay(id, { imageId, fit: safeFit });
    await overlays.apply(
      display,
      { mode: 'image', url: library.url(entry.file), fit: safeFit },
      { mode: 'image', imageId, fit: safeFit },
      { fade: store.get('fade') }
    );
  },

  async restore(id) {
    await overlays.restore(id, { fade: store.get('fade') });
  },

  async restoreAll() {
    await overlays.restoreAll({ fade: store.get('fade') });
  },
};

// Wrap handlers so the UI always gets { ok, error } rather than a rejected promise.
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      const result = await fn(...args);
      return { ok: true, result };
    } catch (err) {
      console.error(`${channel} failed:`, err);
      return { ok: false, error: err.message || String(err) };
    } finally {
      broadcast();
    }
  });
}

function registerIpc() {
  ipcMain.handle('state:get', () => buildState());

  handle('action:blank', (id) => actions.blank(id));
  handle('action:freeze', (id) => actions.freeze(id));
  handle('action:image', (id, imageId, fit) => actions.image(id, imageId, fit));
  handle('action:restore', (id) => actions.restore(id));
  handle('action:restore-all', () => actions.restoreAll());

  handle('display:select', (id) => store.set('selectedDisplayId', id));
  handle('display:prefs', (id, prefs) => {
    const clean = {};
    if (prefs.fit === 'fit' || prefs.fit === 'fill') clean.fit = prefs.fit;
    if (typeof prefs.imageId === 'string' || prefs.imageId === null) clean.imageId = prefs.imageId;
    rememberForDisplay(id, clean);
  });
  handle('display:identify', () => identifyDisplays());

  handle('library:choose', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Add images',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'] }],
    });
    if (res.canceled) return { added: [], skipped: [] };
    return library.add(res.filePaths);
  });
  handle('library:add', (paths) => library.add(Array.isArray(paths) ? paths.filter((p) => typeof p === 'string') : []));
  handle('library:remove', async (imageId) => {
    for (const id of overlays.activeIds()) {
      const state = overlays.stateOf(id);
      if (state.mode === 'image' && state.imageId === imageId) {
        const n = describeDisplays().find((d) => d.id === id)?.number;
        throw new Error(`That image is on Screen ${n} right now. Restore the screen first.`);
      }
    }
    await library.remove(imageId);
    const perDisplay = { ...store.get('perDisplay') };
    for (const key of Object.keys(perDisplay)) {
      if (perDisplay[key].imageId === imageId) perDisplay[key] = { ...perDisplay[key], imageId: null };
    }
    store.set('perDisplay', perDisplay);
  });
  handle('library:open-folder', () => shell.openPath(library.dir));

  handle('settings:set', (patch) => {
    if (typeof patch.fade === 'boolean') store.set('fade', patch.fade);
    if (typeof patch.openAtLogin === 'boolean') app.setLoginItemSettings({ openAtLogin: patch.openAtLogin });
  });

  handle('window:focus', () => {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  handle('update:check', () => updater.check());
  handle('update:install', async () => {
    overlays.destroyAll();
    updater.install();
  });
}

// ---------------------------------------------------------------------------
// Identify: flash a big number on every screen for a couple of seconds.

function identifyDisplays() {
  for (const w of identifyWindows) if (!w.isDestroyed()) w.destroy();
  identifyWindows = [];
  const size = 260;
  for (const d of describeDisplays()) {
    const b = d.bounds;
    const win = new BrowserWindow({
      x: Math.round(b.x + (b.width - size) / 2),
      y: Math.round(b.y + (b.height - size) / 2),
      width: size,
      height: size,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      webPreferences: { contextIsolation: true, sandbox: true },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setIgnoreMouseEvents(true);
    win.loadFile(path.join(__dirname, '..', 'overlay', 'identify.html'), {
      query: { n: String(d.number), label: d.label },
    });
    win.once('ready-to-show', () => win.showInactive());
    setTimeout(() => !win.isDestroyed() && win.destroy(), 2200);
    identifyWindows.push(win);
  }
}

// ---------------------------------------------------------------------------
// Global shortcuts

function registerShortcuts() {
  const send = (action) => () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('hotkey', action);
  };
  const handlers = {
    blank: send('blank'),
    freeze: send('freeze'),
    image: send('image'),
    // The panic key works in the main process directly, whatever the UI is doing.
    restoreAll: () => actions.restoreAll().finally(broadcast),
  };
  for (const [key, accel] of Object.entries(SHORTCUTS)) {
    try {
      shortcutStatus[key] = globalShortcut.register(accel, handlers[key]);
    } catch {
      shortcutStatus[key] = false;
    }
  }
}

// ---------------------------------------------------------------------------
// Main window

function savedBounds() {
  const b = store.get('windowBounds');
  if (!b) return null;
  const visible = screen.getAllDisplays().some((d) => {
    const wa = d.workArea;
    return b.x < wa.x + wa.width - 80 && b.x + b.width > wa.x + 80 && b.y >= wa.y - 10 && b.y < wa.y + wa.height - 80;
  });
  return visible ? b : null;
}

function createMainWindow() {
  const bounds = savedBounds();
  const workArea = screen.getPrimaryDisplay().workArea;
  mainWindow = new BrowserWindow({
    width: bounds ? bounds.width : 500,
    height: bounds ? bounds.height : Math.min(880, workArea.height - 40),
    x: bounds ? bounds.x : undefined,
    y: bounds ? bounds.y : undefined,
    minWidth: 440,
    minHeight: 560,
    show: false,
    title: 'Screen Tools',
    icon: ICON,
    backgroundColor: '#F5F6F8',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'renderer', 'preload.js'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  mainWindow.setMenu(null);
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());

  // Links never open inside the app.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());

  let moveTimer = null;
  const onMove = () => {
    clearTimeout(moveTimer);
    moveTimer = setTimeout(broadcast, 150);
  };
  mainWindow.on('move', onMove);
  mainWindow.on('resize', onMove);

  mainWindow.on('close', () => {
    if (!mainWindow.isMinimized() && !mainWindow.isMaximized()) store.set('windowBounds', mainWindow.getBounds());
  });
  // Closing the window closes the app (and gives every screen back).
  mainWindow.on('closed', () => {
    mainWindow = null;
    app.quit();
  });
}

// ---------------------------------------------------------------------------

function start() {
  app.setAppUserModelId(APP_ID);

  store = new Store();
  library = new Library(store);
  overlays = new Overlays({
    onChange: broadcast,
    onEscape: (id) => actions.restore(id).finally(broadcast),
  });
  updater = new Updater(broadcast);

  protocol.handle('st-image', (request) => {
    const url = new URL(request.url);
    const rel = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    const full = url.host === 'library' ? library.resolve(rel) : null;
    if (!full) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(full).toString());
  });

  registerIpc();
  createMainWindow();
  registerShortcuts();
  updater.init();

  screen.on('display-added', broadcast);
  screen.on('display-removed', (_e, display) => {
    overlays.drop(display.id);
    broadcast();
  });
  screen.on('display-metrics-changed', (_e, display) => {
    overlays.reposition(display);
    broadcast();
  });
}

app.on('before-quit', () => overlays && overlays.destroyAll());
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
