'use strict';

// End-to-end check of Screen Tools, driven like a person would use it.
// Runs against the source (default) or an installed/packaged copy (--exe), with a throwaway profile.
//
//   node tests/smoke.js                                   # from source
//   node tests/smoke.js --exe "C:\...\Screen Tools.exe" --version 2026.1203.1 --shots out
//
// Exits non-zero if any check fails. The Release workflow runs this on Windows against the
// freshly installed build and refuses to publish if it fails.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { _electron } = require('playwright-core');

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : null;
};
const EXE = opt('exe');
const VERSION = opt('version');
const SHOTS = opt('shots');
const ROOT = path.join(__dirname, '..');
const FIXTURES = ['charlie', 'alpha', 'bravo'].map((n) => path.join(__dirname, 'fixtures', `${n}.png`));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  (${detail})` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeout = 5000) {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    if (Date.now() > end) return null;
    await sleep(100);
  }
}

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-tools-test-'));
  // Pretend we're updating from an older version, so "What's new" should appear.
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ lastSeenVersion: '2026.1201.1' }));
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

  const app = await _electron.launch({
    executablePath: EXE || require('electron'),
    // (--no-sandbox is only needed on Linux test machines, which run as root.)
    args: [...(EXE ? [] : [ROOT]), ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    env: { ...process.env, SCREEN_TOOLS_USER_DATA: profile, SCREEN_TOOLS_DISABLE_UPDATES: '1' },
    timeout: 60000,
  });
  const shot = async (page, name) => {
    if (!SHOTS) return;
    await sleep(400); // let open/close animations finish
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }).catch(() => {});
  };

  try {
    const win = await app.firstWindow();
    const errors = [];
    win.on('pageerror', (e) => errors.push(e.message));
    await win.waitForSelector('.screen-tile', { timeout: 30000 });
    await sleep(500);
    await shot(win, '01-start');

    const getState = () => win.evaluate(() => window.api.getState());
    let state = await getState();

    // --- Basics
    check('window opens with at least one screen', state.displays.length >= 1);
    if (VERSION) check(`version is ${VERSION}`, state.version === VERSION, state.version);
    const font = await win.evaluate(async () => {
      await document.fonts.ready;
      return { loaded: document.fonts.check('600 15px Poppins'), family: getComputedStyle(document.body).fontFamily };
    });
    check('Poppins font is loaded and used', font.loaded && font.family.startsWith('Poppins'), font.family);

    if (EXE) {
      const updateConfig = await app.evaluate(() => {
        const file = require('path').join(process.resourcesPath, 'app-update.yml');
        return require('fs').existsSync(file) ? require('fs').readFileSync(file, 'utf8') : '';
      }).catch(async () =>
        app.evaluate(() => {
          const r = process.mainModule.require;
          const file = r('path').join(process.resourcesPath, 'app-update.yml');
          return r('fs').existsSync(file) ? r('fs').readFileSync(file, 'utf8') : '';
        })
      );
      check('auto-update points at bobchomp/screentools', /owner:\s*bobchomp/.test(updateConfig) && /repo:\s*screentools/.test(updateConfig));
    }

    // --- What's new
    const whatsNewOpen = await until(() => win.isVisible('#whatsnew-dialog'));
    check("What's new appears after an update", !!whatsNewOpen || !/^\d+\.\d+\.\d+$/.test(state.version), state.version);
    if (whatsNewOpen) {
      const text = await win.textContent('#whatsnew-body');
      if (VERSION) {
        // A release with no changelog lines (e.g. a rebuild) has nothing of its own to list.
        const { parse } = require('../src/main/changelog');
        const own = parse(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8')).find((s) => s.version === VERSION);
        if (own && own.items.length) check(`What's new lists version ${VERSION}`, text.includes(VERSION), text.slice(0, 200));
        else check(`What's new doesn't list ${VERSION} (no notes for it)`, !text.includes(VERSION), text.slice(0, 200));
      }
      await shot(win, '02-whats-new');
      await win.click('#whatsnew-dialog button[value="ok"]');
      const seen = await until(() => JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8')).lastSeenVersion === state.version);
      check("What's new is only shown once", seen);
    }

    // --- Required-update popup (fed each stage of an update, as the updater would send them)
    {
      const base = await getState();
      const send = (update) =>
        app.evaluate(({ BrowserWindow }, s) => {
          const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes('index.html'));
          w.webContents.send('state', s);
        }, { ...base, update });
      const text = () => win.textContent('#update-dialog');

      await send({ state: 'downloading', version: '9999.1.1', percent: 40, mandatory: true });
      check('required update shows a popup', await until(() => win.isVisible('#update-dialog')));
      check('popup shows download progress', (await text()).includes('40%'));
      await shot(win, '02b-required-update');
      await win.keyboard.press('Escape');
      await sleep(300);
      check("popup can't be closed with Esc", await win.isVisible('#update-dialog'));
      await send({ state: 'ready', version: '9999.1.1', mandatory: true });
      check('popup says it is installing', await until(async () => (await text()).includes('Installing')));
      await send({ state: 'error', version: '9999.1.1', message: "Couldn't reach the update server.", mandatory: true });
      check('failed download offers Try again / Continue', await until(() => win.isVisible('#update-retry')) && (await win.isVisible('#update-skip')));
      await send(base.update);
      check('popup goes away when no update is required', await until(async () => !(await win.isVisible('#update-dialog'))));
    }

    // --- Library: add, sort, reorder, rename
    await app.evaluate(({ dialog }, files) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: files });
    }, FIXTURES);
    await win.click('#library-empty');
    check('images can be added to the library', await until(async () => (await win.$$('.thumb')).length === 3));
    const libraryDir = path.join(profile, 'images');
    check('library keeps its own copies of images', fs.readdirSync(libraryDir).filter((f) => f.endsWith('.png')).length === 3);

    const names = async () => (await getState()).images.map((i) => i.name);
    await win.click('#sort-images');
    await win.click('#sort-menu [data-sort="name"]');
    check('Sort → Name A–Z', await until(async () => (await names()).join() === 'alpha.png,bravo.png,charlie.png'), (await names()).join());

    await win.click('.thumb:nth-child(1)', { button: 'right' });
    await win.click('#image-menu [data-cmd="right"]');
    check('right-click → Move later reorders', await until(async () => (await names()).join() === 'bravo.png,alpha.png,charlie.png'), (await names()).join());

    await win.click('.thumb:nth-child(1)', { button: 'right' });
    await shot(win, '03-image-menu');
    await win.click('#image-menu [data-cmd="rename"]');
    await win.fill('#rename-input', 'Welcome slide');
    await win.click('#rename-dialog button[value="ok"]');
    check('right-click → Rename', await until(async () => (await names())[0] === 'Welcome slide'), (await names()).join());

    // Drag the last image to the front.
    await win.dragAndDrop('.thumb:nth-child(3)', '.thumb:nth-child(1)', { targetPosition: { x: 4, y: 20 } });
    check('drag to reorder', await until(async () => (await names())[0] === 'charlie.png'), (await names()).join());

    // --- Takeovers on the first screen
    state = await getState();
    const target = state.displays[0];
    await win.click(`.screen-tile[data-id="${target.id}"]`);
    const overlays = () =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .filter((w) => w.webContents.getURL().includes('overlay.html'))
          .map((w) => ({ visible: w.isVisible(), bounds: w.getBounds(), top: w.isAlwaysOnTop(), opacity: w.getOpacity() }))
      );
    const visibleOverlays = async () => (await overlays()).filter((x) => x.visible);
    // The overlay page that is currently showing (hidden ones wait, ready, for every screen).
    const shownOverlayPage = () =>
      until(async () => {
        for (const p of app.windows().filter((w) => w.url().includes('overlay.html'))) {
          if (await p.evaluate(() => document.visibilityState === 'visible').catch(() => false)) return p;
        }
        return null;
      });
    check(
      'takeover windows are ready in advance (hidden)',
      await until(async () => {
        const all = await overlays();
        return all.length >= state.displays.length && all.every((x) => !x.visible);
      }),
      JSON.stringify(await overlays())
    );
    const confirmIfAsked = async () => {
      if (await until(() => win.isVisible('#confirm-dialog'), 1500)) await win.click('#confirm-ok');
    };
    // Chromium on Linux never makes a window exactly screen-sized (it's always 1px short), so
    // allow that there. On Windows — what we ship — it must match exactly.
    const slack = process.platform === 'linux' ? 1 : 0;
    const covers = (o) =>
      o && o.visible && o.top && o.bounds.x === target.bounds.x && o.bounds.y === target.bounds.y &&
      target.bounds.width - o.bounds.width <= slack && o.bounds.width <= target.bounds.width &&
      target.bounds.height - o.bounds.height <= slack && o.bounds.height <= target.bounds.height;

    // Blank
    await win.click('#btn-blank');
    await confirmIfAsked();
    let o = await until(async () => (await overlays()).find((x) => x.visible && x.opacity === 1));
    check('Blank covers the whole screen, on top', covers(o), JSON.stringify(o));
    check('Blank is solid (not see-through)', o && o.opacity === 1);
    await shot(win, '04-blank');

    // Watchdog brings back a hidden takeover.
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('overlay.html') && w.isVisible()).hide()
    );
    check('takeover comes back if something hides it', await until(async () => (await visibleOverlays()).length === 1, 2000));

    await win.click('#btn-blank'); // now "Unblank screen"
    check('Unblank from the tile', await until(async () => (await visibleOverlays()).length === 0));

    // Image
    await win.click('.thumb:nth-child(1)');
    await win.click('#btn-image');
    await confirmIfAsked();
    o = await until(async () => (await overlays()).find((x) => x.visible && x.opacity === 1));
    check('Image covers the whole screen', covers(o), JSON.stringify(o));
    const overlayPage = await shownOverlayPage();
    const imageShown = overlayPage &&
      (await until(() => overlayPage.evaluate(() => {
        const img = document.querySelector('#stage .layer:last-child img');
        return !!img && img.complete && img.naturalWidth > 0;
      })));
    check('Image is actually displayed', imageShown);
    if (overlayPage) await shot(overlayPage, '05-image-on-screen');
    await win.click('#btn-image-stop');
    check('Hide image from the tile', await until(async () => (await visibleOverlays()).length === 0));

    // Freeze. Put a bright red square on the screen first, to check the frozen picture is
    // really what was on screen (and in the right colours).
    const red = { x: 120, y: 120, size: 160 };
    await app.evaluate(async ({ BrowserWindow }, { bounds, red }) => {
      const w = new BrowserWindow({
        x: bounds.x + red.x, y: bounds.y + red.y, width: red.size, height: red.size,
        frame: false, show: false, focusable: false, alwaysOnTop: true, backgroundColor: '#ff0000', title: 'test-red',
      });
      await w.loadURL('about:blank');
      w.showInactive();
    }, { bounds: target.bounds, red });
    await sleep(800);
    await win.click('#btn-freeze');
    await confirmIfAsked();
    o = await until(async () => (await overlays()).find((x) => x.visible && x.opacity === 1), 8000);
    check('Freeze covers the whole screen', covers(o), JSON.stringify(o));
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'test-red')?.destroy());
    const freezePage = await shownOverlayPage();
    const pixel = freezePage &&
      (await until(() => freezePage.evaluate(({ red, scale }) => {
        const c = document.querySelector('#stage .layer canvas.frozen');
        if (!c || !c.width) return null;
        const at = Math.round((red.x + red.size / 2) * scale);
        const [r, g, b] = c.getContext('2d').getImageData(at, at, 1, 1).data;
        return { r, g, b, size: `${c.width}x${c.height}` };
      }, { red, scale: target.pixels.width / target.bounds.width })));
    check('Freeze shows what was on screen, in the right colours', pixel && pixel.r > 200 && pixel.g < 60 && pixel.b < 60, JSON.stringify(pixel));
    check('Freeze tile shows a preview', await until(async () => {
      const t = (await getState()).takeovers[target.id];
      return t && t.mode === 'freeze' && typeof t.preview === 'string' && t.preview.startsWith('data:image/');
    }));
    await win.click('#btn-freeze'); // now "Unfreeze screen"
    check('Unfreeze from the tile', await until(async () => (await visibleOverlays()).length === 0));

    // Freeze again (the usual case: a ready window waiting) and time it.
    await sleep(1000);
    await win.click('#btn-freeze');
    await confirmIfAsked();
    await until(async () => (await visibleOverlays()).length === 1, 8000);
    await win.click('#btn-freeze');
    await until(async () => (await visibleOverlays()).length === 0);
    const readLog = () => {
      const dir = path.join(profile, 'logs');
      return fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('') : '';
    };
    const timings = readLog().match(/Freeze: on screen \d+ms after pressing[^\n]*/g) || [];
    timings.forEach((t) => console.log('      ' + t.trim()));
    const lastMs = timings.length ? Number(/on screen (\d+)ms/.exec(timings[timings.length - 1])[1]) : null;
    check('Freeze appears quickly (under 0.5 s)', lastMs != null && lastMs < 500, `${lastMs}ms`);

    // --- Help: diagnostics + log file
    await win.click('#settings-open');
    await shot(win, '06-settings');
    await win.click('#copy-diagnostics');
    const clip = await until(() =>
      app.evaluate(({ clipboard }) => clipboard.readText()).then((t) => (t.includes('Screen Tools diagnostics') ? t : null))
    );
    check('Copy diagnostics puts a report on the clipboard', clip && clip.includes(state.version) && clip.includes('Recent log'));
    const logDir = path.join(profile, 'logs');
    const logText = fs.existsSync(logDir) ? fs.readdirSync(logDir).map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')).join('') : '';
    check('log file records what happened', logText.includes('starting') && logText.includes('action:blank'));
    await win.click('#settings-close');

    check('no errors in the window', errors.length === 0, errors.join(' | '));
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(profile, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
