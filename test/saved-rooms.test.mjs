import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSavedRooms } from '../lib/saved-rooms.mjs'

const rec = (id, extra = {}) => ({ id, name: 'Room ' + id, invite: 'alpha bravo charlie delta echo foxtrot', kind: 'invite', max: 8, ...extra })

test('saved rooms persist across restarts with name, invite and last used', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pearup-sr-'))
  const file = path.join(dir, 'rooms.json')
  const a = createSavedRooms({ file })
  await a.load()
  await a.upsert(rec('aaaaaaaa'))
  await a.upsert(rec('bbbbbbbb', { lastUsed: 1 }))
  await a.setNick('Ada')
  const b = createSavedRooms({ file })
  const snap = await b.load()
  assert.equal(snap.nick, 'Ada')
  assert.equal(snap.rooms.length, 2)
  assert.equal(snap.rooms[0].id, 'aaaaaaaa') // most recently used first
  assert.equal(snap.rooms[0].name, 'Room aaaaaaaa')
  assert.equal(snap.rooms[0].invite, 'alpha bravo charlie delta echo foxtrot')
  assert.equal(fs.statSync(file).mode & 0o077, 0) // owner-only
})

test('touch, open flag, block list, forget', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pearup-sr-'))
  const s = createSavedRooms({ file: path.join(dir, 'r.json') })
  await s.load()
  await s.upsert(rec('aaaaaaaa', { lastUsed: 1 }))
  await s.touch('aaaaaaaa')
  assert.ok(s.list().rooms[0].lastUsed > 1)
  await s.setOpen('aaaaaaaa', true)
  assert.equal(s.list().rooms[0].open, true)
  const key = 'ab'.repeat(32)
  await s.setBlocked('aaaaaaaa', [{ key, nick: 'Mallory', reason: 'user' }, { key: 'short' }])
  assert.deepEqual(s.list().rooms[0].blocked.map((b) => b.key), [key])
  await s.forget('aaaaaaaa')
  assert.equal(s.list().rooms.length, 0)
})

test('invalid records are refused and a corrupt file does not crash', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pearup-sr-'))
  const file = path.join(dir, 'r.json')
  const s = createSavedRooms({ file })
  await s.load()
  await assert.rejects(() => s.upsert({ id: 'x', invite: 'a' }))
  await assert.rejects(() => s.upsert({ id: 'aaaaaaaa' }))
  fs.writeFileSync(file, '{not json')
  const again = createSavedRooms({ file })
  assert.deepEqual((await again.load()).rooms, [])
  assert.ok(fs.existsSync(file + '.bad'))
})

test('a codec can encrypt the file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pearup-sr-'))
  const file = path.join(dir, 'r.json')
  const codec = {
    encode: (t) => Buffer.from(Buffer.from(t).map((b) => b ^ 0x5a)),
    decode: (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString()
  }
  const s = createSavedRooms({ file, codec })
  await s.load()
  await s.upsert(rec('aaaaaaaa'))
  assert.ok(!fs.readFileSync(file, 'utf8').includes('alpha'))
  const t = createSavedRooms({ file, codec })
  assert.equal((await t.load()).rooms.length, 1)
})

test('the pinned owner key and the owner-signed ban list are saved per room', async () => {
  const { generateIdentity, signBans } = await import('../lib/identity.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pearup-sr-'))
  const file = path.join(dir, 'r.json')
  const s = createSavedRooms({ file })
  await s.load()
  await s.upsert(rec('aaaaaaaa'))
  const owner = generateIdentity()
  const list = { v: 1, room: 'aaaaaaaa', owner: owner.id, seq: 2, ts: 5, bans: [{ ipk: 'cd'.repeat(32), nick: 'user4', ts: 4 }] }
  const bans = { list, sig: signBans(owner, list) }
  await s.setOwnership('aaaaaaaa', { ownerKey: owner.id, bans })
  // a second app start reads the same file
  const s2 = createSavedRooms({ file })
  const r = (await s2.load()).rooms[0]
  assert.equal(r.ownerKey, owner.id)
  assert.deepEqual(r.bans, bans)
  // junk is dropped, not trusted
  await s2.setOwnership('aaaaaaaa', { ownerKey: 'nope', bans: { list: { v: 2 }, sig: 'x' } })
  const r2 = s2.list().rooms[0]
  assert.equal(r2.ownerKey, owner.id)
  assert.equal(r2.bans, null)
})

test('the device identity is created once per profile and read back', async () => {
  const { loadOrCreateIdentity } = await import('../lib/identity-store.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pearup-id-'))
  const file = path.join(dir, 'identity.json')
  const a = await loadOrCreateIdentity({ file })
  const b = await loadOrCreateIdentity({ file })
  assert.equal(a.id, b.id)
  assert.match(a.id, /^[0-9a-f]{64}$/)
  assert.equal(fs.statSync(file).mode & 0o077, 0)
  const other = await loadOrCreateIdentity({ file: path.join(dir, 'other.json') })
  assert.notEqual(other.id, a.id)
})

test('an async codec (as used with Electron safeStorage) still round-trips', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pearup-sr-'))
  const file = path.join(dir, 'r.json')
  const codec = {
    encode: async (t) => Buffer.from('X' + t),
    decode: async (b) => b.toString().slice(1)
  }
  const s = createSavedRooms({ file, codec })
  await s.load()
  await s.upsert(rec('aaaaaaaa'))
  assert.ok(fs.readFileSync(file).toString().startsWith('X{'))
  const t = createSavedRooms({ file, codec })
  assert.equal((await t.load()).rooms[0].id, 'aaaaaaaa')
})

test('concurrent async saves are serialized, coalesced, and never clobber newer state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pearup-sr-race-'))
  const file = path.join(dir, 'rooms.json')
  let active = 0
  let maxConcurrent = 0
  let encodeCalls = 0
  // First encode takes longer than later ones (would overwrite newer state without serialization)
  const codec = {
    async encode (text) {
      const n = ++encodeCalls
      active++
      if (active > maxConcurrent) maxConcurrent = active
      await new Promise((r) => setTimeout(r, n === 1 ? 60 : 5))
      active--
      return Buffer.from(text, 'utf8')
    },
    async decode (buf) { return buf.toString('utf8') }
  }
  const s = createSavedRooms({ file, codec })
  await s.load()
  await Promise.all([
    s.upsert(rec('aaaaaaaa', { name: 'First' })),
    s.setOpen('aaaaaaaa', true),
    s.setMeta('aaaaaaaa', { name: 'Latest', max: 25 }),
    s.setNick('Ada'),
    s.upsert(rec('bbbbbbbb', { name: 'Second' }))
  ])
  assert.equal(maxConcurrent, 1, 'codec.encode never overlaps')
  assert.ok(encodeCalls <= 2, `coalesced back-to-back mutations (expected <= 2 writes, got ${encodeCalls})`)
  const reloaded = createSavedRooms({ file, codec })
  const snap = await reloaded.load()
  assert.equal(snap.nick, 'Ada')
  assert.equal(snap.rooms.length, 2)
  assert.equal(snap.rooms.find((r) => r.id === 'aaaaaaaa').name, 'Latest')
  assert.equal(snap.rooms.find((r) => r.id === 'aaaaaaaa').open, true)
  assert.equal(snap.rooms.find((r) => r.id === 'aaaaaaaa').max, 25)
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')).length, 0, 'no leftover temp files')
})
