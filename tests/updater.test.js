'use strict';

// Unit test for the update logic (src/main/updater.js) with a stand-in for electron-updater.
//   node tests/updater.test.js

const { EventEmitter } = require('events');
const { Updater } = require('../src/main/updater');

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  (${detail})` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fake() {
  const u = new EventEmitter();
  u.checks = 0;
  u.installs = [];
  u.checkForUpdates = async () => {
    u.checks++;
  };
  u.quitAndInstall = (...args) => u.installs.push(args);
  return u;
}

function make(extra = {}) {
  const au = fake();
  const log = { before: 0 };
  const statuses = [];
  const updater = new Updater((s) => statuses.push(s), {
    packaged: true,
    autoUpdater: au,
    beforeInstall: () => log.before++,
    installDelayMs: 50,
    launchTimeoutMs: 100,
    ...extra,
  });
  updater.init();
  return { au, updater, log, statuses };
}

async function main() {
  const quiet = console.log;
  console.log = (...a) => (String(a[0]).startsWith('Update:') ? null : quiet(...a));
  console.warn = () => {};

  // 1. Update found at launch: required, downloads, installs by itself.
  {
    const { au, updater, log } = make();
    check('checks straight away on launch', au.checks === 1);
    au.emit('checking-for-update');
    au.emit('update-available', { version: '2026.1203.1' });
    check('update found at launch is required', updater.status.mandatory && updater.status.state === 'downloading');
    au.emit('download-progress', { percent: 42.4 });
    check('progress is reported', updater.status.percent === 42 && updater.status.mandatory);
    au.emit('update-downloaded', { version: '2026.1203.1' });
    check('ready, still required', updater.status.state === 'ready' && updater.status.mandatory);
    await sleep(100);
    check('installs automatically', au.installs.length === 1 && au.installs[0][0] === true && au.installs[0][1] === true);
    check('screens are given back before installing', log.before === 1);
  }

  // 2. Offline at launch: app opens normally.
  {
    const { au, updater } = make();
    au.emit('checking-for-update');
    au.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
    check('offline at launch does not block', !updater.status.mandatory && updater.status.state === 'error');
    check('offline message is friendly', updater.status.message === "Couldn't reach the update server.");
  }

  // 3. Up to date at launch; update found later by the 4-hourly check is NOT forced.
  {
    const { au, updater } = make();
    au.emit('checking-for-update');
    au.emit('update-not-available');
    check('up to date at launch', updater.status.state === 'up-to-date' && !updater.status.mandatory);
    au.emit('update-available', { version: '2026.1203.2' });
    au.emit('update-downloaded', { version: '2026.1203.2' });
    await sleep(100);
    check('mid-session update is not forced', !updater.status.mandatory && au.installs.length === 0);
    updater.install();
    check('"Restart to update" still installs it', au.installs.length === 1);
  }

  // 4. Required download fails: stays required, can retry or skip.
  {
    const { au, updater } = make();
    au.emit('update-available', { version: '2026.1203.3' });
    au.emit('error', new Error('ECONNRESET'));
    check('failed required download stays required', updater.status.mandatory && updater.status.state === 'error');
    updater.retry();
    check('try again restarts the download', au.checks === 2 && updater.status.state === 'downloading' && updater.status.mandatory);
    au.emit('error', new Error('ECONNRESET'));
    updater.skip();
    check('continue without updating releases the app', !updater.status.mandatory);
    au.emit('update-downloaded', { version: '2026.1203.3' });
    await sleep(100);
    check('after skipping, nothing installs by itself', au.installs.length === 0);
  }

  // 5. Very slow launch check: once the launch window has passed, a late answer isn't forced.
  {
    const { au, updater } = make();
    await sleep(150);
    au.emit('update-available', { version: '2026.1203.4' });
    check('slow check found update late: not forced', !updater.status.mandatory);
  }

  // 6. Skip does nothing unless a required update actually failed.
  {
    const { au, updater } = make();
    au.emit('update-available', { version: '2026.1203.5' });
    updater.skip();
    check("can't skip a required update that's downloading fine", updater.status.mandatory);
  }

  console.log = quiet;
  console.log(failures ? `\n${failures} check(s) failed.` : '\nAll updater checks passed.');
  process.exit(failures ? 1 : 0);
}

main();
