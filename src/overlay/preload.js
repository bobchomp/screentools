'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('overlay', {
  onRender: (cb) => ipcRenderer.on('overlay:render', (_e, payload) => cb(payload)),
  onReveal: (cb) => ipcRenderer.on('overlay:reveal', () => cb()),
  rendered: (requestId, info) => ipcRenderer.send('overlay:rendered', requestId, info),
  escape: () => ipcRenderer.send('overlay:escape'),
});
