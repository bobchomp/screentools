'use strict';

// Windows-only check: does anything flash on screen when Freeze appears?
//
// Puts a red square on the screen, then samples one pixel in the middle of it as fast as
// Windows allows while Freeze happens. A correct freeze shows red the whole time (the live red
// square, then the frozen picture of it). Anything else (black, the desktop...) is a flash, and
// the log says what colour and for how long. (Windows briefly shows a newly shown window as
// black; see "showTransparent" in src/main/overlays.js.) Exits non-zero on any flash.
// The Release workflow runs it against the installed app.
//
//   node tests/flash-probe.js --exe "C:\...\Screen Tools.exe" [--runs 3]

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { _electron } = require('playwright-core');

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const EXE = opt('exe');
const RUNS = Number(opt('runs', '3'));
const ACTIONS = opt('actions', 'freeze').split(',');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SAMPLER = `
Add-Type -TypeDefinition @"
using System; using System.Diagnostics; using System.Runtime.InteropServices; using System.Text;
public static class Probe {
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("gdi32.dll")] static extern uint GetPixel(IntPtr dc, int x, int y);
  public static string Run(int x, int y, int ms) {
    SetProcessDPIAware();
    var sb = new StringBuilder(); IntPtr dc = GetDC(IntPtr.Zero);
    Console.WriteLine("READY"); Console.Out.Flush();
    var sw = Stopwatch.StartNew(); uint last = 0xFFFFFFFF; int n = 0;
    while (sw.ElapsedMilliseconds < ms) {
      uint c = GetPixel(dc, x, y); n++;
      if (c != last) { sb.AppendLine(sw.Elapsed.TotalMilliseconds.ToString("0.0") + " " + (c & 0xFF).ToString("X2") + ((c >> 8) & 0xFF).ToString("X2") + ((c >> 16) & 0xFF).ToString("X2")); last = c; }
    }
    ReleaseDC(IntPtr.Zero, dc);
    sb.AppendLine("SAMPLES " + n);
    return sb.ToString();
  }
}
"@
[Console]::Out.Write([Probe]::Run([int]$args[0], [int]$args[1], [int]$args[2]))
`;

function sample(x, y, ms) {
  const script = path.join(os.tmpdir(), 'flash-sampler.ps1');
  fs.writeFileSync(script, SAMPLER);
  const ps = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, String(x), String(y), String(ms)]);
  let out = '';
  let readyResolve;
  const ready = new Promise((r) => (readyResolve = r));
  ps.stdout.on('data', (d) => {
    out += d;
    if (out.includes('READY')) readyResolve();
  });
  ps.stderr.on('data', (d) => process.stderr.write(d));
  const done = new Promise((r) => ps.on('exit', () => r(out.replace(/^READY\s*/, ''))));
  return { ready, done };
}

// "elapsedMs RRGGBB" changes -> readable summary of non-red stretches.
function summarise(text) {
  const lines = text.trim().split(/\r?\n/);
  const samples = (lines.find((l) => l.startsWith('SAMPLES')) || '').split(' ')[1];
  const changes = lines.filter((l) => /^\d/.test(l)).map((l) => {
    const [t, c] = l.split(' ');
    return { t: Number(t), c };
  });
  const isRed = (c) => {
    const r = parseInt(c.slice(0, 2), 16), g = parseInt(c.slice(2, 4), 16), b = parseInt(c.slice(4, 6), 16);
    return r > 200 && g < 60 && b < 60;
  };
  const flashes = [];
  changes.forEach((ch, i) => {
    if (!isRed(ch.c)) {
      const end = changes[i + 1] ? changes[i + 1].t : null;
      flashes.push(`#${ch.c} for ${end == null ? 'rest' : (end - ch.t).toFixed(1) + 'ms'}`);
    }
  });
  return { samples, flashes, changes: changes.map((c) => `${c.t}:${c.c}`).join(' ') };
}

let failures = 0;
const mode = 'probe';

async function run() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'st-flash-'));
  const app = await _electron.launch({
    executablePath: EXE,
    env: { ...process.env, SCREEN_TOOLS_USER_DATA: profile, SCREEN_TOOLS_DISABLE_UPDATES: '1' },
    timeout: 60000,
  });
  const win = await app.firstWindow();
  await win.waitForSelector('.screen-tile');
  // Close What's new if it shows.
  await sleep(1500);
  await win.keyboard.press('Escape').catch(() => {});
  const state = await win.evaluate(() => window.api.getState());
  const target = state.displays[0];
  await win.click(`.screen-tile[data-id="${target.id}"]`);
  const scale = target.pixels.width / target.bounds.width;

  // Big red square in the middle of the screen, above everything (the control window included).
  const sq = 400;
  const rx = target.bounds.x + Math.round((target.bounds.width - sq) / 2);
  const ry = target.bounds.y + Math.round((target.bounds.height - sq) / 2);
  await app.evaluate(async ({ BrowserWindow }, { rx, ry, sq }) => {
    const w = new BrowserWindow({ x: rx, y: ry, width: sq, height: sq, frame: false, show: false, focusable: false, alwaysOnTop: true, backgroundColor: '#ff0000', title: 'probe-red' });
    w.setAlwaysOnTop(true, 'pop-up-menu');
    await w.loadURL('about:blank');
    w.showInactive();
  }, { rx, ry, sq });
  await sleep(1500);
  const px = Math.round((rx + sq / 2) * scale);
  const py = Math.round((ry + sq / 2) * scale);

  const visible = () =>
    app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.webContents.getURL().includes('overlay.html') && w.isVisible()).length);
  const until = async (fn, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await fn()) return true;
      await sleep(50);
    }
    return false;
  };

  for (const action of ACTIONS) {
    for (let run = 1; run <= RUNS; run++) {
      await sleep(1200); // let the ready window be re-made after the last restore
      const s = sample(px, py, 2500);
      await s.ready;
      await sleep(400);
      // Straight to the action (no confirmation click, which would also change the screen).
      await win.evaluate(({ action, id }) => window.api[action](id), { action, id: target.id }).catch((e) => console.log('action failed', e.message));
      const result = summarise(await s.done);
      if (result.flashes.length || Number(result.samples) < 50) failures++;
      console.log(`[${mode}] ${action} #${run}: ${result.flashes.length ? 'FLASH ' + result.flashes.join(', ') : 'no flash'}  (${result.samples} samples)`);
      console.log(`         ${result.changes}`);
      await until(async () => (await visible()) === 1);
      await win.evaluate(({ id }) => window.api.restore(id), { id: target.id }).catch(() => {});
      await until(async () => (await visible()) === 0);
    }
  }
  const logs = path.join(profile, 'logs');
  const log = fs.readdirSync(logs).map((f) => fs.readFileSync(path.join(logs, f), 'utf8')).join('');
  (log.match(/Freeze: on screen[^\n]*/g) || []).forEach((l) => console.log(`[${mode}] ${l.trim()}`));
  await app.close();
}

run()
  .then(() => {
    console.log(failures ? `${failures} freeze(s) flashed.` : 'No flashes.');
    process.exit(failures ? 1 : 0);
  })
  .catch((err) => {
    console.log(`Probe failed: ${err.stack}`);
    process.exit(1);
  });
