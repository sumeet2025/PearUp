'use strict'

/*
 * Preload — exposes a small, safe `window.app` API to the renderer.
 *
 *   window.app.send(msg)        -> send a command object to the P2P worker
 *   window.app.onEvent(handler) -> subscribe to worker/pear events
 *   window.app.getAbout()       -> app, author, and runtime versions
 *   window.app.openExternal(url)-> open an allow-listed https URL
 *   window.app.rooms(op, arg)   -> saved rooms list (list/upsert/touch/forget/...)
 *   window.app.inviteQr(link)   -> PNG data URL of a pearup://join/... QR
 *   window.app.getInstanceLabel()-> label of this copy ("User2"), or null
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

  rooms (op, arg) {
    return ipcRenderer.invoke('rooms', op, arg)
  },

  inviteQr (link) {
    return ipcRenderer.invoke('invite-qr', link)
  },

  getInstanceLabel () {
    return ipcRenderer.invoke('instance-label')
  },

  platform: process.platform,

  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome
  }
})
