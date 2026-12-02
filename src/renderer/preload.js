'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('api', {
  getState: () => invoke('state:get'),
  onState: (cb) => ipcRenderer.on('state', (_e, state) => cb(state)),
  onHotkey: (cb) => ipcRenderer.on('hotkey', (_e, action) => cb(action)),

  blank: (displayId) => invoke('action:blank', displayId),
  freeze: (displayId) => invoke('action:freeze', displayId),
  showImage: (displayId, imageId, fit) => invoke('action:image', displayId, imageId, fit),
  restore: (displayId) => invoke('action:restore', displayId),
  restoreAll: () => invoke('action:restore-all'),

  selectDisplay: (displayId) => invoke('display:select', displayId),
  setDisplayPrefs: (displayId, prefs) => invoke('display:prefs', displayId, prefs),
  identify: () => invoke('display:identify'),

  chooseImages: () => invoke('library:choose'),
  addImageFiles: (files) => invoke('library:add', [...files].map((f) => webUtils.getPathForFile(f))),
  removeImage: (imageId) => invoke('library:remove', imageId),
  renameImage: (imageId, name) => invoke('library:rename', imageId, name),
  reorderImages: (ids) => invoke('library:reorder', ids),
  sortImages: (mode) => invoke('library:sort', mode),
  openImageFolder: () => invoke('library:open-folder'),

  copyDiagnostics: () => invoke('diagnostics:copy'),
  openLogFolder: () => invoke('logs:open-folder'),
  getWhatsNew: () => invoke('whatsnew:get'),
  markWhatsNewSeen: () => invoke('whatsnew:seen'),
  logError: (message) => ipcRenderer.send('log:renderer', String(message)),

  setSettings: (patch) => invoke('settings:set', patch),
  focusWindow: () => invoke('window:focus'),
  checkForUpdates: () => invoke('update:check'),
  installUpdate: () => invoke('update:install'),
  retryUpdate: () => invoke('update:retry'),
  skipUpdate: () => invoke('update:skip'),
});
