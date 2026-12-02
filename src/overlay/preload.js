'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('overlay', {
  onRender: (cb) => ipcRenderer.on('overlay:render', (_e, payload) => cb(payload)),
  onReveal: (cb) => ipcRenderer.on('overlay:reveal', () => cb()),
  rendered: (requestId) => ipcRenderer.send('overlay:rendered', requestId),
  escape: () => ipcRenderer.send('overlay:escape'),
});
