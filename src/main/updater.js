'use strict';

// Auto-update from GitHub Releases (bobchomp/screentools) via electron-updater.
//
// On launch: check straight away. If an update is available it is *required*: the UI shows a
// popup that can't be dismissed while it downloads, then it installs and Screen Tools restarts.
// If the check can't reach GitHub (offline, venue Wi-Fi, ...) the app opens normally; if a
// required download fails, the user can try again or carry on without it, so a bad network
// can never lock them out.
//
// While running: a check every 4 hours downloads quietly and offers "Restart to update", so a
// live event is never interrupted.

const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;
const LAUNCH_CHECK_TIMEOUT_MS = 20 * 1000; // after this, a slow check no longer blocks anything
const INSTALL_DELAY_MS = 2500; // let people read "Installing…" before the app closes

class Updater {
  /**
   * @param {(status) => void} onStatus     called whenever the status changes
   * @param {object} [opts]
   * @param {() => void} [opts.beforeInstall]  e.g. give every screen back before quitting
   * @param {boolean} [opts.packaged]          defaults to app.isPackaged
   * @param {object} [opts.autoUpdater]        injected in tests; defaults to electron-updater's
   * @param {number} [opts.launchTimeoutMs]     / installDelayMs: shortened in tests
   */
  constructor(onStatus, opts = {}) {
    this.onStatus = onStatus;
    this.beforeInstall = opts.beforeInstall || (() => {});
    this.packaged = opts.packaged != null ? opts.packaged : require('electron').app.isPackaged;
    this.injected = opts.autoUpdater || null;
    this.status = { state: this.packaged ? 'idle' : 'dev' };
    this.autoUpdater = null;
    this.launchPhase = false; // true until the launch check has an answer
    this.mandatory = false; // true while a launch-time update is being forced
    this.installTimer = null;
    this.launchTimeoutMs = opts.launchTimeoutMs || LAUNCH_CHECK_TIMEOUT_MS;
    this.installDelayMs = opts.installDelayMs || INSTALL_DELAY_MS;
  }

  set(status) {
    const next = { ...status, mandatory: this.mandatory };
    if (next.state !== this.status.state || next.version !== this.status.version || next.mandatory !== this.status.mandatory) {
      console.log('Update:', next.state, next.version || '', next.mandatory ? '(required)' : '', next.message || '');
    }
    this.status = next;
    this.onStatus(next);
  }

  init() {
    if (!this.packaged) return; // nothing to update when running from source
    if (process.env.SCREEN_TOOLS_DISABLE_UPDATES === '1') {
      // Used by the automated Windows test so a test run never downloads anything.
      this.status = { state: 'disabled' };
      return;
    }

    const autoUpdater = this.injected || require('electron-updater').autoUpdater;
    this.autoUpdater = autoUpdater;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = console;

    autoUpdater.on('checking-for-update', () => this.set({ state: 'checking' }));
    autoUpdater.on('update-not-available', () => {
      this.endLaunchPhase();
      this.mandatory = false;
      this.set({ state: 'up-to-date', checkedAt: new Date().toISOString() });
    });
    autoUpdater.on('update-available', (info) => {
      if (this.launchPhase) this.mandatory = true; // found at launch: required
      this.endLaunchPhase();
      this.set({ state: 'downloading', version: info.version, percent: 0 });
    });
    autoUpdater.on('download-progress', (p) =>
      this.set({ state: 'downloading', version: this.status.version, percent: Math.round(p.percent) })
    );
    autoUpdater.on('update-downloaded', (info) => {
      this.set({ state: 'ready', version: info.version });
      if (this.mandatory) {
        clearTimeout(this.installTimer);
        this.installTimer = setTimeout(() => this.install(), this.installDelayMs);
      }
    });
    autoUpdater.on('error', (err) => {
      // Keep a downloaded update usable even if a later background check fails.
      if (this.status.state === 'ready') return;
      if (this.launchPhase) {
        // Couldn't even check at launch (offline etc.): open normally.
        this.endLaunchPhase();
        this.mandatory = false;
      }
      this.set({ state: 'error', version: this.status.version, message: friendlyError(err) });
    });

    this.launchPhase = true;
    this.launchTimer = setTimeout(() => this.endLaunchPhase(), this.launchTimeoutMs);
    this.check();
    this.interval = setInterval(() => this.check(), CHECK_EVERY_MS);
    if (this.interval.unref) this.interval.unref();
  }

  endLaunchPhase() {
    this.launchPhase = false;
    clearTimeout(this.launchTimer);
  }

  check() {
    if (!this.autoUpdater || this.status.state === 'ready' || this.status.state === 'downloading') return;
    this.autoUpdater.checkForUpdates().catch(() => {});
  }

  // "Try again" after a required download failed.
  retry() {
    if (!this.autoUpdater) return;
    if (this.mandatory) this.set({ state: 'downloading', version: this.status.version, percent: 0 });
    this.autoUpdater.checkForUpdates().catch(() => {});
  }

  // "Continue without updating" after a required download failed. It'll be required again next launch.
  skip() {
    if (!this.mandatory || this.status.state !== 'error') return;
    this.mandatory = false;
    console.warn('Update: required update skipped after an error');
    this.set({ ...this.status });
  }

  install() {
    if (this.autoUpdater && this.status.state === 'ready') {
      this.beforeInstall();
      // Silent install keeps the per-user / per-machine choice made on first install, then relaunches.
      this.autoUpdater.quitAndInstall(true, true);
    }
  }
}

function friendlyError(err) {
  const msg = String((err && err.message) || err);
  if (/ENOTFOUND|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EAI_AGAIN|net::/i.test(msg)) return "Couldn't reach the update server.";
  return 'Something went wrong with the update.';
}

module.exports = { Updater };
