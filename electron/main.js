'use strict'

/*
 * PearUp — Electron main process (follows the hello-pear-electron template).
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
 *   --name <label>    label shown in the window title ("PearUp — <label>")
 *   --window-position x,y  where to put the window (used by `npm run multi`)
 */

const { app, BrowserWindow, ipcMain, session, Menu, shell, dialog, safeStorage } = require('electron')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const PearRuntime = require('pear-runtime')
const QRCode = require('qrcode')
const pkg = require('../package.json')
const author = require('../lib/author.json')
const {
  flagValue,
  resolveStoragePath,
  resolveInstanceLabel,
  windowTitleFor,
  parseWindowPosition,
  ALREADY_RUNNING_MESSAGE,
  IDENTITY_LOAD_FAILED_MESSAGE
} = require('./cli-args')
const { makeSafeStorageCodec } = require('./safe-storage-codec')
const { isLegacyDecryptArgv, runLegacyDecrypt } = require('./legacy-decrypt-cli')
const { migrateDefaultProfile, reencryptDefaultProfileFiles } = require('./migrate-profile')

// ---------------------------------------------------------------- CLI flags
const argv = process.argv.slice(1)

// Helper process: decrypt rooms/identity under the old app name (PearTalk)
// and print JSON to stdout. Must run before whenReady so the Keychain /
// libsecret identity is still "PearTalk".
const isLegacyHelper = isLegacyDecryptArgv(process.argv)
if (isLegacyHelper) {
  runLegacyDecrypt({ app, safeStorage, argv: process.argv })
}

// A trailing bare digit is what `npm start 2` produces; treat it as
// `--storage ./.instances/2`. Must set userData before taking the instance lock
// so start:2 / start:3 / start:4 each get their own lock.
const customStorage = isLegacyHelper ? null : resolveStoragePath(argv)
if (!isLegacyHelper) {
  if (customStorage) {
    // Isolate the Chromium profile as well so multiple local instances can run.
    app.setPath('userData', customStorage)
  } else {
    // First launch after the PearTalk → PearUp rename: copy the default
    // profile (rooms, identity, bans, Local State) and leave the old folder.
    try {
      const migrated = migrateDefaultProfile({ appData: app.getPath('appData') })
      if (migrated.migrated) {
        console.log('[pearup] copied saved profile from ' + migrated.src + ' to ' + migrated.dest)
      }
    } catch (err) {
      console.error('[pearup] profile migration:', err)
    }
  }
}

const updatesEnabled = argv.includes('--updates')

// --bootstrap host:port[,host:port]  use a private HyperDHT (e.g. `npm run testnet`)
// instead of the public bootstrap nodes. Handy for offline/same-machine testing.
const bootstrap = flagValue(argv, '--bootstrap') || ''

// Label for this copy (e.g. "User2" or "3"), shown in the window title.
// `--name <label>`, or the folder name when the profile is ./.instances/<x>.
const instanceLabel = isLegacyHelper ? null : resolveInstanceLabel(argv, customStorage)
const windowTitle = windowTitleFor(instanceLabel)
const windowPosition = isLegacyHelper ? null : parseWindowPosition(flagValue(argv, '--window-position'))

function smokeEnv () {
  return process.env.CI || process.env.PEARUP_SMOKE || process.env.PEARTALK_SMOKE ||
    process.env.PEARUP_NO_DIALOG || process.env.PEARTALK_NO_DIALOG
}

// One running app per profile (userData folder). A second `npm start` on the
// default profile focuses the existing window instead of sharing the cache.
const gotTheLock = isLegacyHelper ? false : app.requestSingleInstanceLock()
if (!isLegacyHelper && !gotTheLock) {
  // A modal dialog hangs headless CI / xvfb smokes; print instead there.
  if (smokeEnv()) {
    console.error(ALREADY_RUNNING_MESSAGE)
  } else {
    dialog.showErrorBox('PearUp is already running', ALREADY_RUNNING_MESSAGE)
  }
  app.exit(0)
} else if (gotTheLock) {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
}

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
        const msg = JSON.parse(line)
        sendToRenderer(msg)
        // CI/packaging smoke test: PEARUP_SMOKE=1 (or PEARTALK_SMOKE=1) exits as soon as the Bare worker reports ready.
        if ((process.env.PEARUP_SMOKE || process.env.PEARTALK_SMOKE) && msg.ev === 'worker-ready') {
          console.log('[smoke] worker-ready storage=' + (msg.storage || ''))
          setTimeout(() => app.quit(), 500)
        }
      } catch (err) {
        console.error('[pearup] bad worker message:', err)
      }
    }
  })

  worker.on('error', (err) => {
    console.error('[pearup] worker error:', err)
    sendToRenderer({ ev: 'worker-error', message: String(err && err.message || err) })
  })

  worker.on('close', () => {
    sendToRenderer({ ev: 'worker-closed' })
  })

  // Give the worker this profile's long-lived device identity (kept in userData,
  // encrypted with the OS keychain where available). Blocks and bans follow it.
  // Await the load (the 0.3.3 async change left `.seed` on the Promise, so the
  // worker never received the saved seed and fell back after 8 s).
  loadIdentitySeed()
    .then((seed) => { if (worker) worker.write(JSON.stringify({ cmd: 'set-identity', seed }) + '\n') })
    .catch((err) => {
      console.error('[pearup] identity:', err)
      try { if (worker) worker.write(JSON.stringify({ cmd: 'set-identity', error: String((err && err.message) || err) }) + '\n') } catch {}
      sendToRenderer({ ev: 'toast', text: IDENTITY_LOAD_FAILED_MESSAGE, level: 'error' })
    })
}

// Started as soon as the app is ready, so the seed is usually already in hand
// when the worker starts. Must `await` loadOrCreateIdentity — it returns a
// Promise, and `.seed` on that Promise is always undefined.
let identitySeedPromise = null
function loadIdentitySeed () {
  if (!identitySeedPromise) {
    identitySeedPromise = (async () => {
      const { loadOrCreateIdentity } = await import('../lib/identity-store.mjs')
      const ident = await loadOrCreateIdentity({
        file: path.join(app.getPath('userData'), 'identity.json'),
        codec: makeCodec()
      })
      return ident.seed
    })()
  }
  return identitySeedPromise
}

ipcMain.on('to-worker', (_event, msg) => {
  try {
    if (worker) worker.write(JSON.stringify(msg) + '\n')
  } catch (err) {
    console.error('[pearup] failed to write to worker:', err)
  }
})


// ---------------------------------------------------------------- about
// Author identity (npub, Primal, Lightning) is copied from TVFrame:
// https://github.com/sumeet2025/tvframe app/src/main/res/values/strings.xml
const ALLOWED_EXTERNAL = new Set([
  author.repoUrl,
  author.githubUrl,
  author.primalUrl
])

function depVersion (name) {
  try {
    return require(path.join(__dirname, '..', 'node_modules', name, 'package.json')).version
  } catch {
    return null
  }
}

function gitCommit () {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim() || null
  } catch {
    return null
  }
}

function bareVersion () {
  try {
    const v = require(path.join(__dirname, '..', 'node_modules', 'bare-sidecar', 'versions.json'))
    return v && v.bare ? v.bare : null
  } catch {
    return null
  }
}

async function qrDataUrl (content, dark = '#0b0e14') {
  return QRCode.toDataURL(content, {
    margin: 2,
    width: 240,
    errorCorrectionLevel: 'M',
    color: { dark, light: '#ffffff' }
  })
}

async function collectAbout () {
  const [primalQr, zapQr] = await Promise.all([
    qrDataUrl(author.primalUrl, '#0b0e14'),
    qrDataUrl('lightning:' + author.lightning, '#854d0e')
  ])
  return {
    name: 'PearUp',
    productName: pkg.productName,
    description: 'P2P rooms with chat, calls and games. No server.',
    version: pkg.version,
    commit: gitCommit(),
    license: pkg.license,
    author,
    versions: {
      electron: process.versions.electron,
      chromium: process.versions.chrome,
      node: process.versions.node,
      bare: bareVersion(),
      'pear-runtime': depVersion('pear-runtime'),
      'bare-sidecar': depVersion('bare-sidecar'),
      hyperswarm: depVersion('hyperswarm'),
      hyperdht: depVersion('hyperdht'),
      'hypercore-crypto': depVersion('hypercore-crypto'),
      'chess.js': depVersion('chess.js'),
      b4a: depVersion('b4a'),
      '@scure/bip39': depVersion('@scure/bip39'),
      'sodium-universal': depVersion('sodium-universal'),
      jsqr: depVersion('jsqr')
    },
    qr: {
      primal: { label: 'Follow on Primal', caption: author.primalDisplay, dataUrl: primalQr, content: author.primalUrl },
      zap: { label: 'Send a Zap', caption: author.lightning, dataUrl: zapQr, content: 'lightning:' + author.lightning }
    }
  }
}

function setupAbout () {
  app.setAboutPanelOptions({
    applicationName: 'PearUp',
    applicationVersion: pkg.version,
    version: gitCommit() || pkg.version,
    copyright: '© Sumeet  ·  Apache-2.0',
    authors: [author.name + ' (' + author.githubUrl.replace('https://', '') + ')'],
    website: author.repoUrl,
    credits: 'P2P rooms with chat, calls and games. No server.\nNostr: ' + author.npub + '\n' + author.primalDisplay + '  ·  ' + author.lightning
  })

  const isMac = process.platform === 'darwin'
  const template = [
    ...(isMac
      ? [{
          label: 'PearUp',
          submenu: [
            { role: 'about' },
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit' }
          ]
        }]
      : []),
    {
      label: 'File',
      submenu: [isMac ? { role: 'close' } : { role: 'quit' }]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' }, { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      role: 'help',
      submenu: [
        ...(!isMac ? [{ role: 'about' }] : []),
        { label: 'Repository', click: () => shell.openExternal(author.repoUrl) },
        { label: 'Nostr profile (Primal)', click: () => shell.openExternal(author.primalUrl) }
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

ipcMain.handle('about', () => collectAbout())
// The label of this copy, for the small "Window: …" note in the sidebar.
ipcMain.handle('instance-label', () => instanceLabel)
ipcMain.handle('open-external', (_e, url) => {
  if (typeof url === 'string' && ALLOWED_EXTERNAL.has(url)) return shell.openExternal(url)
  return false
})

// ------------------------------------------------------- saved rooms (local)
// The list of rooms (name, invite, last used, block list) lives in userData.
// The invite is a secret, so the file is encrypted with the OS keychain
// (Electron safeStorage) when available, and always owner-only (0600).
let savedRooms = null
function makeCodec () {
  // Async first, with a short timeout; fall back to the deprecated sync
  // methods if async is missing, throws, or hangs (seen on some Windows setups).
  return makeSafeStorageCodec(require('electron').safeStorage)
}
async function getSavedRooms () {
  if (savedRooms) return savedRooms
  const { createSavedRooms } = await import('../lib/saved-rooms.mjs')
  const codec = makeCodec()
  savedRooms = createSavedRooms({ file: path.join(app.getPath('userData'), 'rooms.json'), codec })
  await savedRooms.load()
  return savedRooms
}

ipcMain.handle('rooms', async (_e, op, arg) => {
  try {
    const store = await getSavedRooms()
    switch (op) {
      case 'list': return { ok: true, ...store.list() }
      case 'upsert': return { ok: true, ...await store.upsert(arg) }
      case 'touch': return { ok: true, ...await store.touch(String(arg)) }
      case 'forget': return { ok: true, ...await store.forget(String(arg)) }
      case 'setNick': return { ok: true, ...await store.setNick(arg) }
      case 'setOpen': return { ok: true, ...await store.setOpen(String(arg.id), !!arg.open) }
      case 'setMeta': return { ok: true, ...await store.setMeta(String(arg.id), arg) }
      case 'setBlocked': return { ok: true, ...await store.setBlocked(String(arg.id), arg.list) }
      case 'setOwnership': return { ok: true, ...await store.setOwnership(String(arg.id), arg) }
      case 'setTree': return { ok: true, ...await store.setTree(String(arg.id), arg.tree) }
    }
    return { ok: false, error: 'unknown op' }
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) }
  }
})

// Invite QR codes (pearup://join/<words>). The QR is exactly as secret as the words.
ipcMain.handle('invite-qr', async (_e, link) => {
  // the words, plus the signed ticket of a personal invite or group link (?t=...)
  if (typeof link !== 'string' || !/^pearup:\/\/join\/[a-z-]{3,200}(\?t=[A-Za-z0-9_-]{20,2000})?$/.test(link)) return null
  // a ticket makes the code dense, so draw it with more pixels per square
  return QRCode.toDataURL(link, { margin: 2, width: link.includes('?t=') ? 720 : 320, errorCorrectionLevel: 'M', color: { dark: '#0b0e14', light: '#ffffff' } })
})

// ------------------------------------------------------------------ window
async function createWindow () {
  pear = new PearRuntime({
    ...pkg, // provides name, version and the upgrade link required by the updater
    updates: updatesEnabled,
    dir: path.join(app.getPath('userData'), 'pear-runtime'),
    app: getAppPath()
  })
  pear.on('error', (err) => console.error('[pearup] pear runtime:', err))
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
    title: windowTitle,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  if (windowPosition) win.setPosition(windowPosition.x, windowPosition.y)

  // The page sets its own <title> (and adds an unread count like "(2) PearUp").
  // Keep our title instead, so the label stays visible, but carry the unread
  // count over.
  win.on('page-title-updated', (event, pageTitle) => {
    event.preventDefault()
    const unread = /^\((\d+)\)\s/.exec(pageTitle || '')
    win.setTitle(unread ? `(${unread[1]}) ${windowTitle}` : windowTitle)
  })

  const indexPath = path.join(__dirname, '..', 'renderer', 'index.html')
  const indexUrl = pathToFileURL(indexPath).href
  const isOwnRenderer = (wc) => {
    if (!win || !wc || wc !== win.webContents) return false
    const u = wc.getURL()
    return u === indexUrl || u.startsWith(indexUrl + '#') || u.startsWith(indexUrl + '?')
  }
  const ALLOWED_PERMISSIONS = new Set(['media', 'clipboard-sanitized-write'])

  // Grant camera/microphone and clipboard write only to our own renderer window.
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission) && isOwnRenderer(wc))
  })
  session.defaultSession.setPermissionCheckHandler((wc, permission) => {
    return ALLOWED_PERMISSIONS.has(permission) && isOwnRenderer(wc)
  })

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== indexUrl) event.preventDefault()
  })

  await win.loadFile(indexPath)

  // Kick this off before the worker so Open existing room does not wait on it.
  loadIdentitySeed().catch((err) => console.error('[pearup] identity preload:', err))
  startWorker()
}

// ---------------------------------------------------------------- lifecycle
// A second instance already called app.exit(); do not boot Pear or a window.
if (gotTheLock) {
  app.whenReady().then(async () => {
    // If rooms.json / identity.json were encrypted under "PearTalk Safe Storage"
    // (macOS / Linux), decrypt them in a helper started under that name and
    // write them again under "PearUp". On Windows the copied Local State is
    // usually enough and this is a no-op. Also runs for --storage profiles,
    // whose folders are not moved.
    try {
      await reencryptDefaultProfileFiles(app.getPath('userData'), makeCodec(), {
        execPath: process.execPath,
        appPath: app.getAppPath(),
        packaged: app.isPackaged
      })
    } catch (err) {
      console.error('[pearup] could not re-encrypt saved files after the rename:', err)
    }
    setupAbout()
    return createWindow()
  })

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
}
