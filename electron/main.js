'use strict'

/*
 * PearTalk — Electron main process (follows the hello-pear-electron template).
 *
 * Responsibilities:
 *  1. Boot the embedded Pear Runtime (P2P OTA updates, Bare workers, storage).
 *  2. Spawn the P2P worker (workers/main.mjs) in the embedded Bare runtime.
 *  3. Create the BrowserWindow and bridge renderer <-> worker traffic
 *     as newline-delimited JSON (NDJSON).
 *
 * CLI flags:
 *   --storage <dir>   isolate all app/pear state into <dir> (run several
 *                     instances on one machine, each with its own identity)
 *   --updates         opt into P2P OTA updates (disabled by default in dev)
 *   --bootstrap <h:p> use a private/local HyperDHT bootstrap (dev/testing)
 */

const { app, BrowserWindow, ipcMain, session } = require('electron')
const path = require('node:path')
const PearRuntime = require('pear-runtime')
const pkg = require('../package.json')

// ---------------------------------------------------------------- CLI flags
const argv = process.argv.slice(1)

function flagValue (name) {
  const i = argv.indexOf(name)
  return i !== -1 && i + 1 < argv.length ? argv[i + 1] : null
}

const customStorage = flagValue('--storage')
if (customStorage) {
  // Isolate the Chromium profile as well so multiple local instances can run.
  app.setPath('userData', path.resolve(customStorage))
}

const updatesEnabled = argv.includes('--updates')

// --bootstrap host:port[,host:port]  use a private HyperDHT (e.g. `npm run testnet`)
// instead of the public bootstrap nodes. Handy for offline/same-machine testing.
const bootstrap = flagValue('--bootstrap') || ''

// ------------------------------------------------------------------ globals
let pear = null
let worker = null
let win = null

function getAppPath () {
  if (!app.isPackaged) return null
  if (process.platform === 'linux' && process.env.APPIMAGE) return process.env.APPIMAGE
  if (process.platform === 'win32') return process.execPath
  return path.join(process.resourcesPath, '..', '..')
}

function sendToRenderer (msg) {
  if (win && !win.isDestroyed()) win.webContents.send('event', msg)
}

// ------------------------------------------------------------- Bare worker
function startWorker () {
  const entry = path.join(__dirname, '..', 'workers', 'main.mjs')

  // pear.run() executes the entry in the embedded Bare runtime and returns
  // a duplex stream connected to the worker's Bare.IPC. The application
  // storage path is passed as the first argument (Bare.argv[2]).
  worker = pear.run(entry, [pear.storage, bootstrap])

  let buf = ''
  worker.on('data', (chunk) => {
    buf += chunk.toString()
    let i
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      try {
        sendToRenderer(JSON.parse(line))
      } catch (err) {
        console.error('[peartalk] bad worker message:', err)
      }
    }
  })

  worker.on('error', (err) => {
    console.error('[peartalk] worker error:', err)
    sendToRenderer({ ev: 'worker-error', message: String(err && err.message || err) })
  })

  worker.on('close', () => {
    sendToRenderer({ ev: 'worker-closed' })
  })
}

ipcMain.on('to-worker', (_event, msg) => {
  try {
    if (worker) worker.write(JSON.stringify(msg) + '\n')
  } catch (err) {
    console.error('[peartalk] failed to write to worker:', err)
  }
})

// ------------------------------------------------------------------ window
async function createWindow () {
  pear = new PearRuntime({
    ...pkg, // provides name, version and the upgrade link required by the updater
    updates: updatesEnabled,
    dir: path.join(app.getPath('userData'), 'pear-runtime'),
    app: getAppPath()
  })
  pear.on('error', (err) => console.error('[peartalk] pear runtime:', err))
  pear.updater.on('updating', () => sendToRenderer({ ev: 'updating' }))
  pear.updater.on('updated', async () => {
    sendToRenderer({ ev: 'updated' })
    try { await pear.updater.applyUpdate() } catch (err) { console.error(err) }
  })

  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#0b0e14',
    title: 'PearTalk',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  // Grant camera/microphone to our own renderer (required for calls).
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    const allowed = ['media', 'mediaKeySystem', 'display-capture', 'clipboard-sanitized-write']
    callback(allowed.includes(permission))
  })
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
    return ['media', 'mediaKeySystem', 'display-capture', 'clipboard-sanitized-write'].includes(permission)
  })

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  await win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'))

  startWorker()
}

// ---------------------------------------------------------------- lifecycle
app.whenReady().then(createWindow)

app.on('window-all-closed', () => app.quit())

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow()
})

let quitting = false
app.on('before-quit', (event) => {
  if (quitting) return
  event.preventDefault()
  quitting = true
  const done = () => app.quit()
  Promise.resolve()
    .then(() => { try { if (worker) worker.destroy() } catch {} })
    .then(() => { try { if (pear) return pear.close() } catch {} })
    .then(done, done)
  // Never hang on teardown:
  setTimeout(done, 2500).unref()
})
