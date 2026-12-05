'use strict';

// Full-screen takeover windows, one per controlled display.
// A takeover is { mode: 'blank' } | { mode: 'freeze', frame } | { mode: 'image', imageId, fit }.

const path = require('path');
const { BrowserWindow, desktopCapturer, ipcMain, screen } = require('electron');

const FADE_MS = 250;
const RENDER_TIMEOUT_MS = 5000;
// How often the watchdog puts takeovers back on top. Cheap (no repaint, never takes focus).
const GUARD_EVERY_MS = 150;

class Overlays {
  constructor({ onChange, onEscape }) {
    this.entries = new Map(); // displayId -> { win, state, ready }
    this.queues = new Map(); // displayId -> promise chain, so actions on one screen never overlap
    this.pending = new Map(); // render request id -> resolve
    this.nextRequest = 1;
    this.onChange = onChange;
    this.guardTimer = null;

    ipcMain.on('overlay:rendered', (_e, requestId, info) => {
      const resolve = this.pending.get(requestId);
      if (resolve) {
        this.pending.delete(requestId);
        resolve(info || {});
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
      // Tool windows stay out of Alt+Tab, so switching programs never lands on a takeover.
      type: 'toolbar',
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
    // Switching to another program: immediately put the takeover back on top.
    win.on('blur', () => this.guardOne(display.id));
    win.on('minimize', () => this.guardOne(display.id));
    win.on('hide', () => this.guardOne(display.id));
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
        resolve({ timedOut: true });
      }, RENDER_TIMEOUT_MS);
      this.pending.set(requestId, (info) => {
        clearTimeout(timer);
        resolve(info);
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
      const firstShow = !entry.shown;
      const freeze = payload.mode === 'freeze';
      const fadeFromLive = firstShow && fade && !freeze;

      // Freeze (and fading in from the live screen) need a picture of the screen. The overlay
      // window — already loaded but still hidden — grabs it itself, straight from a live capture
      // of just this screen, as the very last step before it's shown. So what freezes is what was
      // on screen a moment ago, not half a second ago (which made video visibly jump back).
      let capture = null;
      if (freeze || fadeFromLive) {
        try {
          capture = { sourceId: await screenSourceId(display), ...physicalSize(display) };
        } catch (err) {
          console.warn('Live capture unavailable:', err.message);
        }
      }

      let reply = await this.render(entry.win, { ...payload, capture, fadeFromLive, fade: fade && !firstShow });

      if (freeze && !reply.captured) {
        // Fallback: the older whole-desktop snapshot.
        console.warn('Freeze: live capture failed, using a desktop snapshot instead', reply.error || '');
        const frame = await captureDisplay(display);
        reply = await this.render(entry.win, { mode: 'freeze', frame: frame.toPNG() });
        reply.preview = frame.resize({ width: 360, quality: 'good' }).toDataURL();
      }
      if (freeze) {
        state = { ...state, preview: reply.preview || null };
        if (reply.msSinceCapture != null) console.log(`Freeze: picture taken ${reply.msSinceCapture}ms before showing`);
      }
      entry.state = state;
      if (firstShow) {
        entry.win.showInactive();
        entry.win.setBounds(display.bounds); // re-apply: Windows can shift bounds across mixed-DPI monitors
        entry.win.setAlwaysOnTop(true, 'screen-saver');
        entry.shown = true;
        entry.display = display;
        if (reply.reveal) entry.win.webContents.send('overlay:reveal');
        this.startGuard();
      }
      this.onChange();
    });
  }

  // Keep one takeover visible, on top and covering its screen, whatever else happens.
  guardOne(displayId) {
    const entry = this.entries.get(displayId);
    if (!entry || !entry.shown || !entry.state || entry.leaving || entry.win.isDestroyed()) return;
    const { win } = entry;
    if (win.isMinimized()) {
      noteFix(entry, 'was minimised');
      win.restore();
    }
    if (!win.isVisible()) {
      noteFix(entry, 'was hidden');
      win.showInactive();
    }
    // Re-asserting topmost moves it back to the top of the always-on-top band without
    // activating it, so the program the user switched to keeps the keyboard.
    win.setAlwaysOnTop(true, 'screen-saver');
    const want = entry.display && entry.display.bounds;
    const have = win.getBounds();
    if (want && (have.x !== want.x || have.y !== want.y || have.width !== want.width || have.height !== want.height)) {
      // If resizing already made no difference (e.g. rounding at 125% scaling), don't keep
      // fighting it several times a second.
      const key = JSON.stringify(have);
      if (entry.stuckAt === key) return;
      noteFix(entry, `was at ${key} instead of ${JSON.stringify(want)}`);
      win.setBounds(want);
      if (JSON.stringify(win.getBounds()) === key) entry.stuckAt = key;
    }
  }

  startGuard() {
    if (this.guardTimer) return;
    this.guardTimer = setInterval(() => {
      if (!this.entries.size) {
        clearInterval(this.guardTimer);
        this.guardTimer = null;
        return;
      }
      for (const id of this.entries.keys()) this.guardOne(id);
    }, GUARD_EVERY_MS);
  }

  restore(displayId, { fade }) {
    return this.enqueue(displayId, async () => {
      const entry = this.entries.get(displayId);
      if (!entry) return;
      entry.leaving = true;
      this.entries.delete(displayId);
      this.onChange();
      if (entry.win.isDestroyed()) return;
      // Only now does the window become see-through, for the fade back to the live screen.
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
    if (entry) {
      entry.display = display;
      entry.stuckAt = null;
    }
    if (entry && !entry.win.isDestroyed()) entry.win.setBounds(display.bounds);
  }

  destroyAll() {
    for (const entry of this.entries.values()) {
      if (!entry.win.isDestroyed()) entry.win.destroy();
    }
    this.entries.clear();
  }
}

// Log when the watchdog had to put a takeover back (at most once every 10s per screen),
// so problems like flashing can be traced from the diagnostics.
function noteFix(entry, what) {
  const now = Date.now();
  if (entry.lastFixLog && now - entry.lastFixLog < 10000) return;
  entry.lastFixLog = now;
  console.warn(`Watchdog: takeover on display ${entry.display ? entry.display.id : '?'} ${what}; put back.`);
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

function physicalSize(display) {
  return {
    width: Math.round(display.size.width * display.scaleFactor),
    height: Math.round(display.size.height * display.scaleFactor),
  };
}

// The capture source id for a display. Zero-size thumbnails: no picture is taken, so it's cheap.
async function screenSourceId(display) {
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  let source = sources.find((s) => s.display_id === String(display.id));
  if (!source) {
    const index = screen.getAllDisplays().findIndex((d) => d.id === display.id);
    source = sources[index];
  }
  if (!source) throw new Error('No capture source for that screen.');
  return source.id;
}

// Fallback: grab a still frame of one display from a whole-desktop snapshot (without the cursor).
async function captureDisplay(display) {
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: physicalSize(display) });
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
