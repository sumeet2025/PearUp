'use strict'

// Copy the default profile from the old app name (PearTalk) to PearUp, and
// re-encrypt rooms.json / identity.json when safeStorage is tied to the app
// name (macOS Keychain "<name> Safe Storage", Linux libsecret/kwallet
// application attribute). Windows stores the OSCrypt key in Local State
// inside the profile, so a copy is usually enough there.
//
// Custom --storage / npm start 2 profiles are not moved.

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawn } = require('node:child_process')
const { MAGIC } = require('./safe-storage-codec')

const LEGACY_PRODUCT_NAME = 'PearTalk'
const PRODUCT_NAME = 'PearUp'

const SKIP_NAMES = new Set([
  'SingletonLock',
  'SingletonCookie',
  'SingletonSocket',
  'lockfile',
  'RunningChromeVersion'
])

function isLockName (name) {
  return SKIP_NAMES.has(name) || (typeof name === 'string' && name.endsWith('.lock'))
}

function defaultUserData (appData, productName) {
  return path.join(appData, productName)
}

function profileHasAppData (dir, io = fs) {
  if (!dir || !io.existsSync(dir)) return false
  return io.existsSync(path.join(dir, 'rooms.json')) || io.existsSync(path.join(dir, 'identity.json'))
}

function shouldMigrate (src, dest, io = fs) {
  if (!src || !dest) return false
  if (path.resolve(src) === path.resolve(dest)) return false
  return profileHasAppData(src, io) && !profileHasAppData(dest, io)
}

function copyProfile (src, dest, io = fs) {
  io.mkdirSync(dest, { recursive: true, mode: 0o700 })
  for (const entry of io.readdirSync(src, { withFileTypes: true })) {
    if (isLockName(entry.name)) continue
    const from = path.join(src, entry.name)
    const to = path.join(dest, entry.name)
    if (entry.isDirectory()) copyProfile(from, to, io)
    else if (entry.isSymbolicLink && entry.isSymbolicLink()) continue
    else if (entry.isFile()) io.copyFileSync(from, to)
  }
}

function migrateDefaultProfile ({
  appData,
  srcName = LEGACY_PRODUCT_NAME,
  destName = PRODUCT_NAME,
  io = fs
} = {}) {
  if (!appData) return { migrated: false, reason: 'no-appdata' }
  const src = defaultUserData(appData, srcName)
  const dest = defaultUserData(appData, destName)
  if (!shouldMigrate(src, dest, io)) {
    return { migrated: false, src, dest, reason: 'not-needed' }
  }
  copyProfile(src, dest, io)
  try {
    io.writeFileSync(
      path.join(dest, 'migrated-from-peartalk.json'),
      JSON.stringify({ from: src, to: dest, at: new Date().toISOString(), version: 1 }, null, 2)
    )
  } catch {}
  return { migrated: true, src, dest }
}

function looksEncrypted (buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf)
  return buf.length >= MAGIC.length && buf.subarray(0, MAGIC.length).equals(MAGIC)
}

async function reencryptFile (file, currentCodec, legacyDecrypt, io = fs) {
  if (!io.existsSync(file)) return { file, action: 'missing' }
  const buf = io.readFileSync(file)
  if (!looksEncrypted(buf)) return { file, action: 'plaintext' }
  try {
    await currentCodec.decode(buf)
    return { file, action: 'ok' }
  } catch (err) {
    if (typeof legacyDecrypt !== 'function') {
      const e = new Error('Could not decrypt ' + file + ' with the current app name: ' + String((err && err.message) || err))
      e.cause = err
      throw e
    }
    const text = await legacyDecrypt(file, buf, err)
    if (typeof text !== 'string') throw new Error('Legacy decrypt of ' + file + ' returned no string')
    const encoded = await currentCodec.encode(text)
    const tmp = file + '.tmp'
    io.writeFileSync(tmp, encoded, { mode: 0o600 })
    io.renameSync(tmp, file)
    try { io.chmodSync(file, 0o600) } catch {}
    return { file, action: 'reencrypted' }
  }
}

async function reencryptLegacyFiles (files, currentCodec, legacyDecrypt, io = fs) {
  const results = []
  for (const file of files) {
    results.push(await reencryptFile(file, currentCodec, legacyDecrypt, io))
  }
  return results
}

function legacyDecryptArgs (files, { packaged, appPath } = {}) {
  const args = packaged ? [] : [appPath]
  args.push('--pearup-legacy-decrypt')
  for (const f of files) {
    args.push('--legacy-file', f)
  }
  return args
}

function spawnLegacyDecrypt (files, {
  execPath,
  appPath,
  packaged = false,
  spawnFn = spawn,
  env = process.env,
  timeoutMs = 20000
} = {}) {
  if (!files.length) return Promise.resolve({})
  const args = legacyDecryptArgs(files, { packaged, appPath })
  return new Promise((resolve, reject) => {
    const child = spawnFn(execPath, args, {
      env: { ...env, PEARUP_LEGACY_DECRYPT: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      reject(new Error('Timed out decrypting saved files with the previous app name (PearTalk)'))
    }, timeoutMs)
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('exit', (code) => {
      clearTimeout(timer)
      let parsed = null
      try { parsed = JSON.parse(out.trim().split('\n').filter(Boolean).pop() || '') } catch {}
      if (parsed && parsed.ok && parsed.files) {
        resolve(parsed.files)
        return
      }
      const msg = (parsed && parsed.error) || err.trim() || out.trim() || ('exit ' + code)
      reject(new Error('Could not decrypt saved files with the previous app name (PearTalk): ' + msg))
    })
  })
}

function makeLegacyDecryptFn (opts) {
  let cached = null
  return async function legacyDecrypt (file, _buf, _err) {
    if (!cached) cached = spawnLegacyDecrypt(opts.files, opts)
    const files = await cached
    if (typeof files[file] !== 'string') throw new Error('Legacy decrypt did not return ' + file)
    return files[file]
  }
}

async function reencryptDefaultProfileFiles (userData, currentCodec, spawnOpts, io = fs) {
  const files = ['rooms.json', 'identity.json'].map((name) => path.join(userData, name)).filter((f) => io.existsSync(f))
  if (!files.length) return []
  const legacyDecrypt = makeLegacyDecryptFn({ ...spawnOpts, files })
  return reencryptLegacyFiles(files, currentCodec, legacyDecrypt, io)
}

module.exports = {
  LEGACY_PRODUCT_NAME,
  PRODUCT_NAME,
  SKIP_NAMES,
  isLockName,
  defaultUserData,
  profileHasAppData,
  shouldMigrate,
  copyProfile,
  migrateDefaultProfile,
  looksEncrypted,
  reencryptFile,
  reencryptLegacyFiles,
  legacyDecryptArgs,
  spawnLegacyDecrypt,
  makeLegacyDecryptFn,
  reencryptDefaultProfileFiles
}
