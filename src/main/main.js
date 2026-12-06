'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  net,
  protocol,
  screen,
  shell,
} = require('electron');

// TEMPORARY experiment (tests/flash-probe.js): stop Chromium treating covered/hidden windows as occluded.
if (process.env.SCREEN_TOOLS_SHOW === 'no-occlusion') app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

const { Store } = require('./store');
const { Library } = require('./library');
const { Overlays } = require('./overlays');
const { Updater } = require('./updater');
const logger = require('./logger');
const changelog = require('./changelog');

const APP_ID = 'com.screentools.app';
const ICON = path.join(__dirname, '..', 'renderer', 'icon.png');
const CHANGELOG = path.join(__dirname, '..', '..', 'CHANGELOG.md');

// Hotkeys. B / F / I toggle the action on the selected screen; R restores every screen (panic key).
const SHORTCUTS = {
  blank: 'Control+Alt+B',
  freeze: 'Control+Alt+F',
  image: 'Control+Alt+I',
  restoreAll: 'Control+Alt+R',
};

// The automated test runs against a throwaway profile so it never touches real settings.
if (process.env.SCREEN_TOOLS_USER_DATA) app.setPath('userData', process.env.SCREEN_TOOLS_USER_DATA);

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
let whatsNew = null; // sections to show once after an update, or null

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
    whatsNew,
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
    // The takeover window captures the screen itself, at the last moment (see overlays.apply).
    await overlays.apply(display, { mode: 'freeze' }, { mode: 'freeze' }, { fade: store.get('fade') });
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
    if (channel.startsWith('action:') || channel.startsWith('library:') || channel === 'settings:set') {
      console.log(`${channel}`, describeArgs(channel, args));
    }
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

// Short, readable description of what an action was aimed at, for the log.
function describeArgs(channel, args) {
  if (channel.startsWith('action:') && args.length) {
    const d = describeDisplays().find((x) => x.id === args[0]);
    const rest = args.slice(1).filter((a) => a != null);
    return [d ? `screen ${d.number}` : `display ${args[0]}`, ...rest].join(' ');
  }
  if (channel === 'library:add') return `${(args[0] || []).length} file(s)`;
  if (channel === 'library:rename') return args[0];
  return args.length ? JSON.stringify(args).slice(0, 200) : '';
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
  handle('library:rename', (imageId, name) => library.rename(imageId, name));
  handle('library:reorder', (ids) => library.reorder(Array.isArray(ids) ? ids.filter((i) => typeof i === 'string') : []));
  handle('library:sort', (mode) => library.sort(mode));

  handle('diagnostics:copy', () => {
    clipboard.writeText(diagnostics());
  });
  handle('logs:open-folder', () => shell.openPath(logger.dir()));
  handle('whatsnew:get', () => recentChanges());
  handle('whatsnew:seen', () => {
    whatsNew = null;
    store.set('lastSeenVersion', app.getVersion());
  });
  ipcMain.on('log:renderer', (_e, message) => console.error('Renderer:', String(message).slice(0, 2000)));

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
  handle('update:install', async () => updater.install());
  handle('update:retry', () => updater.retry());
  handle('update:skip', () => updater.skip());
}

// ---------------------------------------------------------------------------
// What's new

function readChangelog() {
  try {
    return changelog.parse(fs.readFileSync(CHANGELOG, 'utf8'));
  } catch (err) {
    console.error('Could not read CHANGELOG.md:', err.message);
    return [];
  }
}

// After an update, collect the notes for every version since the one last seen.
function checkWhatsNew() {
  const current = app.getVersion();
  if (!/^\d+\.\d+\.\d+$/.test(current)) return; // running from source
  let lastSeen = store.get('lastSeenVersion');
  if (!lastSeen) {
    if (!store.existed) {
      // Fresh install: nothing is "new" yet.
      store.set('lastSeenVersion', current);
      return;
    }
    // Updated from a version that predates "What's new": show just this version's notes.
    const previous = readChangelog().filter((s) => changelog.compare(s.version, current) < 0 && s.version !== 'Unreleased');
    lastSeen = previous.length ? previous[0].version : '0';
  }
  if (changelog.compare(current, lastSeen) <= 0) return;
  const sections = changelog.between(readChangelog(), lastSeen, current);
  if (sections.length) {
    whatsNew = sections.slice(0, 5);
    console.log(`What's new: showing ${sections.map((s) => s.version).join(', ')}`);
  } else {
    store.set('lastSeenVersion', current);
  }
}

// For Settings → What's new: the latest few releases (plus unreleased notes when run from source).
function recentChanges() {
  const current = app.getVersion();
  const packaged = /^\d+\.\d+\.\d+$/.test(current);
  return readChangelog()
    .filter((s) => s.items.length && (s.version === 'Unreleased' ? !packaged : !packaged || changelog.compare(s.version, current) <= 0))
    .slice(0, 4);
}

// ---------------------------------------------------------------------------
// Diagnostics: everything useful for tracking down a problem, as plain text.

function diagnostics() {
  const lines = [];
  const add = (k, v) => lines.push(`${k}: ${v}`);
  lines.push('Screen Tools diagnostics');
  lines.push('========================');
  add('Created', new Date().toString());
  add('App version', app.getVersion());
  add('Electron / Chrome', `${process.versions.electron} / ${process.versions.chrome}`);
  add('Windows', `${os.version ? os.version() : os.type()} (${os.release()}, ${process.arch})`);
  add('Locale', app.getLocale());
  add('Update status', JSON.stringify(updater.status));
  lines.push('');
  lines.push('Screens');
  const control = controlDisplayId();
  for (const d of screen.getAllDisplays()) {
    const n = describeDisplays().find((x) => x.id === d.id);
    const t = overlays.stateOf(d.id);
    lines.push(
      `  ${n ? `Screen ${n.number}` : '?'} id=${d.id} "${d.label || ''}" bounds=${JSON.stringify(d.bounds)} ` +
        `scale=${d.scaleFactor} rotation=${d.rotation}${d.id === screen.getPrimaryDisplay().id ? ' primary' : ''}` +
        `${d.id === control ? ' (Screen Tools window here)' : ''} state=${t ? t.mode : 'live'}`
    );
  }
  lines.push('');
  lines.push('Settings');
  add('  Fade', store.get('fade'));
  add('  Start with Windows', app.getLoginItemSettings().openAtLogin);
  add('  Selected screen', selectedDisplayId());
  add('  Shortcuts', Object.entries(SHORTCUTS).map(([k, a]) => `${k}=${a}${shortcutStatus[k] === false ? ' (unavailable)' : ''}`).join(', '));
  add('  Library', `${library.list().length} image(s): ${library.list().map((i) => i.name).join(', ')}`);
  lines.push('');
  lines.push('Recent log');
  lines.push('----------');
  lines.push(logger.recent(300));
  return lines.join('\n');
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
    console.log(`Shortcut: ${action}`);
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('hotkey', action);
  };
  const handlers = {
    blank: send('blank'),
    freeze: send('freeze'),
    image: send('image'),
    // The panic key works in the main process directly, whatever the UI is doing.
    restoreAll: () => {
      console.log('Shortcut: restore all');
      return actions.restoreAll().finally(broadcast);
    },
  };
  for (const [key, accel] of Object.entries(SHORTCUTS)) {
    try {
      shortcutStatus[key] = globalShortcut.register(accel, handlers[key]);
    } catch {
      shortcutStatus[key] = false;
    }
    if (!shortcutStatus[key]) console.warn(`Shortcut ${accel} is in use by another app.`);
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
  logger.init();
  console.log(
    `Screen Tools ${app.getVersion()} starting (Electron ${process.versions.electron}, ${os.version ? os.version() : os.type()} ${os.release()})`
  );

  store = new Store();
  library = new Library(store);
  overlays = new Overlays({
    onChange: broadcast,
    onEscape: (id) => actions.restore(id).finally(broadcast),
  });
  updater = new Updater(broadcast, {
    // Give every screen back before the app closes to install.
    beforeInstall: () => overlays.destroyAll(),
  });
  checkWhatsNew();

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
  // Have a hidden takeover window waiting for every screen, so actions are instant.
  // (After the control window, so it never slows down opening the app.)
  mainWindow.once('show', () => setTimeout(() => overlays.prepareAll(), 500));

  console.log('Displays:', describeDisplays().map((d) => `${d.number}=${d.pixels.width}x${d.pixels.height}@${JSON.stringify(d.bounds)}`).join(' '));
  screen.on('display-added', (_e, display) => {
    console.log('Display added:', display.id, JSON.stringify(display.bounds));
    overlays.prepare(display);
    broadcast();
  });
  screen.on('display-removed', (_e, display) => {
    console.log('Display removed:', display.id);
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
