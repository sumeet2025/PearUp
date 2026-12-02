'use strict'

/*
 * Preload — exposes a small, safe `window.app` API to the renderer.
 *
 *   window.app.send(msg)        -> send a command object to the P2P worker
 *   window.app.onEvent(handler) -> subscribe to worker/pear events
 *   window.app.getAbout()       -> app, author, and runtime versions
 *   window.app.openExternal(url)-> open an allow-listed https URL
 *   window.app.platform         -> process.platform
 *   window.app.versions         -> { electron, chrome }
 */

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('app', {
  send (msg) {
    ipcRenderer.send('to-worker', msg)
  },

  onEvent (handler) {
    const listener = (_event, msg) => handler(msg)
    ipcRenderer.on('event', listener)
    return () => ipcRenderer.removeListener('event', listener)
  },

  getAbout () {
    return ipcRenderer.invoke('about')
  },

  openExternal (url) {
    return ipcRenderer.invoke('open-external', url)
  },

  platform: process.platform,

  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome
  }
})
