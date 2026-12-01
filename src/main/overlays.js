'use strict';

// Full-screen takeover windows, one per controlled display.
// A takeover is { mode: 'blank' } | { mode: 'freeze', frame } | { mode: 'image', imageId, fit }.

const path = require('path');
const { BrowserWindow, desktopCapturer, ipcMain, screen } = require('electron');

const FADE_MS = 250;
const RENDER_TIMEOUT_MS = 5000;

class Overlays {
  constructor({ onChange, onEscape }) {
    this.entries = new Map(); // displayId -> { win, state, ready }
    this.queues = new Map(); // displayId -> promise chain, so actions on one screen never overlap
    this.pending = new Map(); // render request id -> resolve
    this.nextRequest = 1;
    this.onChange = onChange;

    ipcMain.on('overlay:rendered', (_e, requestId) => {
      const resolve = this.pending.get(requestId);
      if (resolve) {
        this.pending.delete(requestId);
        resolve();
      }
    });
    ipcMain.on('overlay:escape', (e) => {
      const id = this.displayIdFor(e.sender);
      if (id != null) onEscape(id);
    });
  }

  displayIdFor(webContents) {
    for (const [id, entry] of this.entries) {
      if (!entry.win.isDestroyed() && entry.win.webContents === webContents) return id;
    }
    return null;
  }

  stateOf(displayId) {
    const entry = this.entries.get(displayId);
    return entry && entry.state ? entry.state : null;
  }

  activeIds() {
    return [...this.entries.entries()].filter(([, e]) => e.state).map(([id]) => id);
  }

  enqueue(displayId, task) {
    const prev = this.queues.get(displayId) || Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    this.queues.set(displayId, next);
    return next;
  }

  createWindow(display) {
    const { x, y, width, height } = display.bounds;
    const win = new BrowserWindow({
      x,
      y,
      width,
      height,
      show: false,
      frame: false,
      // Windows 11 rounds the corners of frameless windows, which leaves slivers of the
      // screen showing in each corner. Square corners and no resize border = full coverage.
      roundedCorners: false,
      thickFrame: false,
      backgroundColor: '#000000',
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      enableLargerThanScreen: true,
      alwaysOnTop: true,
      title: 'Screen Tools',
      webPreferences: {
        preload: path.join(__dirname, '..', 'overlay', 'preload.js'),
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setMenu(null);
    win.on('closed', () => {
      // Closed some other way (e.g. Alt+F4): treat it as a restore.
      const entry = this.entries.get(display.id);
      if (entry && entry.win === win) {
        this.entries.delete(display.id);
        this.onChange();
      }
    });
    const ready = win.loadFile(path.join(__dirname, '..', 'overlay', 'overlay.html'));
    return { win, state: null, ready };
  }

  render(win, payload) {
    return new Promise((resolve) => {
      const requestId = this.nextRequest++;
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve();
      }, RENDER_TIMEOUT_MS);
      this.pending.set(requestId, () => {
        clearTimeout(timer);
        resolve();
      });
      win.webContents.send('overlay:render', { ...payload, requestId });
    });
  }

  /**
   * Put a display into a takeover state. `payload` is what the overlay page needs to draw
   * (mode plus imageUrl/fit or a PNG frame), `state` is what we report back to the UI.
   */
  apply(display, payload, state, { fade }) {
    return this.enqueue(display.id, async () => {
      let entry = this.entries.get(display.id);
      if (!entry || entry.win.isDestroyed()) {
        entry = this.createWindow(display);
        this.entries.set(display.id, entry);
      }
      await entry.ready;
      const firstShow = !entry.win.isVisible();
      await this.render(entry.win, { ...payload, fade: fade && !firstShow });
      entry.state = state;
      if (firstShow) {
        entry.win.setOpacity(fade ? 0 : 1);
        entry.win.showInactive();
        entry.win.setBounds(display.bounds); // re-apply: Windows can shift bounds across mixed-DPI monitors
        entry.win.setAlwaysOnTop(true, 'screen-saver');
        if (fade) await fadeTo(entry.win, 1, FADE_MS);
      }
      this.onChange();
    });
  }

  restore(displayId, { fade }) {
    return this.enqueue(displayId, async () => {
      const entry = this.entries.get(displayId);
      if (!entry) return;
      this.entries.delete(displayId);
      this.onChange();
      if (entry.win.isDestroyed()) return;
      if (fade && entry.win.isVisible()) await fadeTo(entry.win, 0, FADE_MS);
      if (!entry.win.isDestroyed()) entry.win.destroy();
    });
  }

  restoreAll({ fade }) {
    return Promise.all([...this.entries.keys()].map((id) => this.restore(id, { fade })));
  }

  // Display unplugged: drop its window immediately.
  drop(displayId) {
    const entry = this.entries.get(displayId);
    if (!entry) return;
    this.entries.delete(displayId);
    if (!entry.win.isDestroyed()) entry.win.destroy();
    this.onChange();
  }

  // Display moved or changed resolution: keep the window covering it.
  reposition(display) {
    const entry = this.entries.get(display.id);
    if (entry && !entry.win.isDestroyed()) entry.win.setBounds(display.bounds);
  }

  destroyAll() {
    for (const entry of this.entries.values()) {
      if (!entry.win.isDestroyed()) entry.win.destroy();
    }
    this.entries.clear();
  }
}

function fadeTo(win, target, ms) {
  return new Promise((resolve) => {
    if (win.isDestroyed()) return resolve();
    const start = win.getOpacity();
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (win.isDestroyed()) {
        clearInterval(timer);
        return resolve();
      }
      const t = Math.min(1, (Date.now() - startedAt) / ms);
      const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      win.setOpacity(start + (target - start) * eased);
      if (t >= 1) {
        clearInterval(timer);
        resolve();
      }
    }, 16);
  });
}

// Grab a still frame of one display (without the cursor).
async function captureDisplay(display) {
  const size = {
    width: Math.round(display.size.width * display.scaleFactor),
    height: Math.round(display.size.height * display.scaleFactor),
  };
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
  let source = sources.find((s) => s.display_id === String(display.id));
  if (!source) {
    const index = screen.getAllDisplays().findIndex((d) => d.id === display.id);
    source = sources[index];
  }
  if (!source || source.thumbnail.isEmpty()) {
    throw new Error('Windows did not return a picture of that screen.');
  }
  return source.thumbnail;
}

module.exports = { Overlays, captureDisplay };
