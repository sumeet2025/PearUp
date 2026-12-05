import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const {
  LEGACY_PRODUCT_NAME,
  PRODUCT_NAME,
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
  makeLegacyDecryptFn
} = require('../electron/migrate-profile.js')
const { isLegacyDecryptArgv, legacyFilesFromArgv, runLegacyDecrypt } = require('../electron/legacy-decrypt-cli.js')
const { MAGIC, makeSafeStorageCodec } = require('../electron/safe-storage-codec.js')

function tmp () {
  return mkdtempSync(join(tmpdir(), 'pearup-migrate-'))
}

test('default userData paths use the product name under appData', () => {
  assert.equal(defaultUserData('/home/me/.config', 'PearTalk'), join('/home/me/.config', 'PearTalk'))
  assert.equal(defaultUserData(join('C:', 'Users', 'me', 'AppData', 'Roaming'), PRODUCT_NAME), join('C:', 'Users', 'me', 'AppData', 'Roaming', 'PearUp'))
  assert.equal(LEGACY_PRODUCT_NAME, 'PearTalk')
  assert.equal(PRODUCT_NAME, 'PearUp')
})

test('a profile has app data only when rooms.json or identity.json is present', () => {
  const dir = tmp()
  try {
    assert.equal(profileHasAppData(dir), false)
    mkdirSync(join(dir, 'Cache'), { recursive: true })
    writeFileSync(join(dir, 'Cache', 'x'), 'c')
    writeFileSync(join(dir, 'Local State'), '{}')
    assert.equal(profileHasAppData(dir), false)
    writeFileSync(join(dir, 'rooms.json'), '{}')
    assert.equal(profileHasAppData(dir), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('shouldMigrate: empty (or Chromium-only) dest and a populated PearTalk src', () => {
  const root = tmp()
  const src = join(root, 'PearTalk')
  const dest = join(root, 'PearUp')
  try {
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, 'identity.json'), '{"seed":"aa"}')
    assert.equal(shouldMigrate(src, dest), true)
    mkdirSync(join(dest, 'Cache'), { recursive: true })
    writeFileSync(join(dest, 'Cache', 'fresh'), '1')
    assert.equal(shouldMigrate(src, dest), true)
    writeFileSync(join(dest, 'rooms.json'), '{}')
    assert.equal(shouldMigrate(src, dest), false)
    assert.equal(shouldMigrate(src, src), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('copyProfile copies rooms, identity, Local State and skips instance locks', () => {
  const root = tmp()
  const src = join(root, 'src')
  const dest = join(root, 'dest')
  try {
    mkdirSync(join(src, 'pear-runtime', 'app-storage'), { recursive: true })
    writeFileSync(join(src, 'rooms.json'), 'rooms')
    writeFileSync(join(src, 'identity.json'), 'id')
    writeFileSync(join(src, 'Local State'), 'ls')
    writeFileSync(join(src, 'pear-runtime', 'app-storage', 'x'), 's')
    writeFileSync(join(src, 'SingletonLock'), 'lock')
    writeFileSync(join(src, 'SingletonCookie'), 'c')
    writeFileSync(join(src, 'foo.lock'), 'l')
    try { symlinkSync(join(src, 'rooms.json'), join(src, 'link')) } catch { /* windows without privilege */ }
    copyProfile(src, dest)
    assert.equal(readFileSync(join(dest, 'rooms.json'), 'utf8'), 'rooms')
    assert.equal(readFileSync(join(dest, 'identity.json'), 'utf8'), 'id')
    assert.equal(readFileSync(join(dest, 'Local State'), 'utf8'), 'ls')
    assert.equal(readFileSync(join(dest, 'pear-runtime', 'app-storage', 'x'), 'utf8'), 's')
    assert.equal(existsSync(join(dest, 'SingletonLock')), false)
    assert.equal(existsSync(join(dest, 'SingletonCookie')), false)
    assert.equal(existsSync(join(dest, 'foo.lock')), false)
    assert.equal(existsSync(join(dest, 'link')), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('migrateDefaultProfile copies PearTalk → PearUp and leaves the old folder in place', () => {
  const appData = tmp()
  try {
    const src = join(appData, 'PearTalk')
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, 'rooms.json'), 'secret-rooms')
    writeFileSync(join(src, 'identity.json'), 'secret-id')
    const result = migrateDefaultProfile({ appData })
    assert.equal(result.migrated, true)
    const dest = join(appData, 'PearUp')
    assert.equal(readFileSync(join(dest, 'rooms.json'), 'utf8'), 'secret-rooms')
    assert.equal(readFileSync(join(dest, 'identity.json'), 'utf8'), 'secret-id')
    assert.equal(readFileSync(join(src, 'rooms.json'), 'utf8'), 'secret-rooms')
    assert.ok(existsSync(join(dest, 'migrated-from-peartalk.json')))
    assert.equal(migrateDefaultProfile({ appData }).migrated, false)
  } finally { rmSync(appData, { recursive: true, force: true }) }
})

test('migrateDefaultProfile does nothing when there is no legacy profile', () => {
  const appData = tmp()
  try {
    assert.equal(migrateDefaultProfile({ appData }).migrated, false)
    assert.equal(existsSync(join(appData, 'PearUp')), false)
  } finally { rmSync(appData, { recursive: true, force: true }) }
})

function xorCodec (key) {
  const wrap = (buf) => {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
    const out = Buffer.alloc(b.length)
    for (let i = 0; i < b.length; i++) out[i] = b[i] ^ key
    return out
  }
  return {
    encode: async (text) => Buffer.concat([MAGIC, wrap(Buffer.from(text, 'utf8'))]),
    decode: async (buf) => {
      if (!looksEncrypted(buf)) return Buffer.from(buf).toString('utf8')
      return wrap(buf.subarray(MAGIC.length)).toString('utf8')
    }
  }
}

function throwingCodec () {
  return {
    encode: async (text) => Buffer.concat([MAGIC, Buffer.from('NEW:' + text, 'utf8')]),
    decode: async (buf) => {
      if (!looksEncrypted(buf)) return Buffer.from(buf).toString('utf8')
      const inner = buf.subarray(MAGIC.length).toString('utf8')
      if (inner.startsWith('NEW:')) return inner.slice(4)
      throw new Error('wrong safeStorage key')
    }
  }
}

test('looksEncrypted only matches PUENC1', () => {
  assert.equal(looksEncrypted(Buffer.from('{"a":1}')), false)
  assert.equal(looksEncrypted(Buffer.concat([MAGIC, Buffer.from('x')])), true)
})

test('reencryptFile leaves plaintext and currently-readable files alone', async () => {
  const dir = tmp()
  try {
    const plain = join(dir, 'plain.json')
    writeFileSync(plain, '{"ok":true}')
    assert.equal((await reencryptFile(plain, throwingCodec(), async () => 'nope')).action, 'plaintext')
    assert.equal(readFileSync(plain, 'utf8'), '{"ok":true}')

    const ok = join(dir, 'ok.json')
    const cur = throwingCodec()
    writeFileSync(ok, await cur.encode('already-new'))
    assert.equal((await reencryptFile(ok, cur, async () => 'nope')).action, 'ok')
    assert.equal(await cur.decode(readFileSync(ok)), 'already-new')

    assert.equal((await reencryptFile(join(dir, 'missing.json'), cur)).action, 'missing')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('reencryptFile decrypts with the old key and writes under the new key, leaving the source alone', async () => {
  const dir = tmp()
  try {
    const file = join(dir, 'rooms.json')
    const old = xorCodec(0x11)
    const cur = throwingCodec()
    writeFileSync(file, await old.encode('{"name":"TestRoom"}'))
    const srcCopy = join(dir, 'backup.json')
    writeFileSync(srcCopy, readFileSync(file))

    const result = await reencryptFile(file, cur, async () => (await old.decode(readFileSync(srcCopy))))
    assert.equal(result.action, 'reencrypted')
    assert.equal(await cur.decode(readFileSync(file)), '{"name":"TestRoom"}')
    await assert.rejects(() => cur.decode(readFileSync(srcCopy)), /wrong safeStorage key/)
    assert.equal(await old.decode(readFileSync(srcCopy)), '{"name":"TestRoom"}')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('reencryptLegacyFiles re-encrypts only the files the current key cannot read', async () => {
  const dir = tmp()
  try {
    const rooms = join(dir, 'rooms.json')
    const ident = join(dir, 'identity.json')
    const old = xorCodec(0x22)
    const cur = throwingCodec()
    writeFileSync(rooms, await old.encode('rooms-data'))
    writeFileSync(ident, await cur.encode('ident-data'))
    const results = await reencryptLegacyFiles([rooms, ident], cur, async (file) => {
      if (file === rooms) return 'rooms-data'
      throw new Error('should not legacy-decrypt identity')
    })
    assert.deepEqual(results.map((r) => r.action), ['reencrypted', 'ok'])
    assert.equal(await cur.decode(readFileSync(rooms)), 'rooms-data')
    assert.equal(await cur.decode(readFileSync(ident)), 'ident-data')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('legacyDecryptArgs and argv helpers', () => {
  assert.deepEqual(
    legacyDecryptArgs(['/a/rooms.json', '/a/identity.json'], { packaged: true }),
    ['--pearup-legacy-decrypt', '--legacy-file', '/a/rooms.json', '--legacy-file', '/a/identity.json']
  )
  assert.deepEqual(
    legacyDecryptArgs(['/a/rooms.json'], { packaged: false, appPath: '/app' }),
    ['/app', '--pearup-legacy-decrypt', '--legacy-file', '/a/rooms.json']
  )
  assert.equal(isLegacyDecryptArgv(['electron', '.', '--pearup-legacy-decrypt']), true)
  assert.equal(isLegacyDecryptArgv(['electron', '.']), false)
  assert.deepEqual(
    legacyFilesFromArgv(['--pearup-legacy-decrypt', '--legacy-file', '/r', '--legacy-file', '/i']),
    ['/r', '/i']
  )
})

test('spawnLegacyDecrypt parses a successful helper and surfaces a failure', async () => {
  const ok = await spawnLegacyDecrypt(['/f'], {
    execPath: process.execPath,
    spawnFn: (exe, args) => {
      assert.equal(exe, process.execPath)
      assert.ok(args.includes('--pearup-legacy-decrypt'))
      const ee = new EventEmitter()
      ee.stdout = new EventEmitter()
      ee.stderr = new EventEmitter()
      ee.kill = () => {}
      queueMicrotask(() => {
        ee.stdout.emit('data', Buffer.from('{"ok":true,"files":{"/f":"secret"}}\n'))
        ee.emit('exit', 0)
      })
      return ee
    }
  })
  assert.deepEqual(ok, { '/f': 'secret' })

  await assert.rejects(() => spawnLegacyDecrypt(['/f'], {
    execPath: 'x',
    timeoutMs: 5000,
    spawnFn: () => {
      const ee = new EventEmitter()
      ee.stdout = new EventEmitter()
      ee.stderr = new EventEmitter()
      ee.kill = () => {}
      queueMicrotask(() => {
        ee.stdout.emit('data', Buffer.from('{"ok":false,"error":"bad keyring"}\n'))
        ee.emit('exit', 1)
      })
      return ee
    }
  }), /bad keyring/)
})

test('makeLegacyDecryptFn only spawns the helper once for both files', async () => {
  let spawns = 0
  const fn = makeLegacyDecryptFn({
    files: ['/r', '/i'],
    execPath: 'electron',
    spawnFn: () => {
      spawns++
      const ee = new EventEmitter()
      ee.stdout = new EventEmitter()
      ee.stderr = new EventEmitter()
      ee.kill = () => {}
      queueMicrotask(() => {
        ee.stdout.emit('data', Buffer.from('{"ok":true,"files":{"/r":"R","/i":"I"}}\n'))
        ee.emit('exit', 0)
      })
      return ee
    }
  })
  assert.equal(await fn('/r'), 'R')
  assert.equal(await fn('/i'), 'I')
  assert.equal(spawns, 1)
})

test('runLegacyDecrypt sets the old app name before ready and decrypts with that identity', async () => {
  const dir = tmp()
  const names = []
  try {
    const file = join(dir, 'rooms.json')
    const oldStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (t) => Buffer.from('OLD:' + t, 'utf8'),
      decryptString: (buf) => {
        const s = Buffer.from(buf).toString('utf8')
        if (!s.startsWith('OLD:')) throw new Error('not the PearTalk key')
        return s.slice(4)
      }
    }
    const oldCodec = makeSafeStorageCodec(oldStorage)
    writeFileSync(file, await oldCodec.encode('room-payload'))

    let ready = null
    const app = {
      setName (n) { names.push(n) },
      setPath () {},
      whenReady () { return new Promise((resolve) => { ready = resolve }) },
      exit (code) { app.exitCode = code }
    }
    let written = ''
    runLegacyDecrypt({
      app,
      safeStorage: oldStorage,
      argv: ['--pearup-legacy-decrypt', '--legacy-file', file],
      mkdirTmp: () => join(dir, 'helper-tmp'),
      write: (s) => { written += s },
      exit: (code) => { app.exitCode = code }
    })
    assert.deepEqual(names, ['PearTalk'])
    assert.equal(app.exitCode, undefined)
    await ready()
    await new Promise((r) => setImmediate(r))
    const parsed = JSON.parse(written)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.files[file], 'room-payload')
    assert.equal(app.exitCode, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
