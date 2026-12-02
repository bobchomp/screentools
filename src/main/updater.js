'use strict';

// Auto-update from GitHub Releases (bobchomp/screentools) via electron-updater.
// Updates download quietly in the background and install when the app quits,
// or straight away if the user clicks "Restart to update".

const { app } = require('electron');

const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

class Updater {
  constructor(onStatus) {
    this.onStatus = onStatus;
    this.status = { state: app.isPackaged ? 'idle' : 'dev' };
    this.autoUpdater = null;
  }

  set(status) {
    if (status.state !== this.status.state || status.version !== this.status.version) {
      console.log('Update:', status.state, status.version || '', status.message || '');
    }
    this.status = status;
    this.onStatus(status);
  }

  init() {
    if (!app.isPackaged) return; // nothing to update when running from source
    if (process.env.SCREEN_TOOLS_DISABLE_UPDATES === '1') {
      // Used by the automated Windows test so a test run never downloads anything.
      this.status = { state: 'disabled' };
      return;
    }

    const { autoUpdater } = require('electron-updater');
    this.autoUpdater = autoUpdater;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = console;

    autoUpdater.on('checking-for-update', () => this.set({ state: 'checking' }));
    autoUpdater.on('update-not-available', () =>
      this.set({ state: 'up-to-date', checkedAt: new Date().toISOString() })
    );
    autoUpdater.on('update-available', (info) => this.set({ state: 'downloading', version: info.version, percent: 0 }));
    autoUpdater.on('download-progress', (p) =>
      this.set({ state: 'downloading', version: this.status.version, percent: Math.round(p.percent) })
    );
    autoUpdater.on('update-downloaded', (info) => this.set({ state: 'ready', version: info.version }));
    autoUpdater.on('error', (err) => {
      // Keep a downloaded update usable even if a later background check fails.
      if (this.status.state === 'ready') return;
      this.set({ state: 'error', message: friendlyError(err) });
    });

    setTimeout(() => this.check(), 5000);
    setInterval(() => this.check(), CHECK_EVERY_MS);
  }

  check() {
    if (!this.autoUpdater || this.status.state === 'ready' || this.status.state === 'downloading') return;
    this.autoUpdater.checkForUpdates().catch(() => {});
  }

  install() {
    if (this.autoUpdater && this.status.state === 'ready') {
      // Silent install keeps the per-user / per-machine choice made on first install, then relaunches.
      this.autoUpdater.quitAndInstall(true, true);
    }
  }
}

function friendlyError(err) {
  const msg = String((err && err.message) || err);
  if (/ENOTFOUND|ETIMEDOUT|ECONNREFUSED|net::/i.test(msg)) return "Couldn't reach the update server.";
  return "Couldn't check for updates.";
}

module.exports = { Updater };
