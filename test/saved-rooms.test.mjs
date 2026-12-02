import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSavedRooms } from '../lib/saved-rooms.mjs'

const rec = (id, extra = {}) => ({ id, name: 'Room ' + id, invite: 'alpha bravo charlie delta echo foxtrot', kind: 'invite', max: 8, ...extra })

test('saved rooms persist across restarts with name, invite and last used', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pearup-sr-'))
  const file = path.join(dir, 'rooms.json')
  const a = createSavedRooms({ file })
  a.load()
  a.upsert(rec('aaaaaaaa'))
  a.upsert(rec('bbbbbbbb', { lastUsed: 1 }))
  a.setNick('Ada')
  const b = createSavedRooms({ file })
  const snap = b.load()
  assert.equal(snap.nick, 'Ada')
  assert.equal(snap.rooms.length, 2)
  assert.equal(snap.rooms[0].id, 'aaaaaaaa') // most recently used first
  assert.equal(snap.rooms[0].name, 'Room aaaaaaaa')
  assert.equal(snap.rooms[0].invite, 'alpha bravo charlie delta echo foxtrot')
  assert.equal(fs.statSync(file).mode & 0o077, 0) // owner-only
})

test('touch, open flag, block list, forget', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pearup-sr-'))
  const s = createSavedRooms({ file: path.join(dir, 'r.json') })
  s.load()
  s.upsert(rec('aaaaaaaa', { lastUsed: 1 }))
  s.touch('aaaaaaaa')
  assert.ok(s.list().rooms[0].lastUsed > 1)
  s.setOpen('aaaaaaaa', true)
  assert.equal(s.list().rooms[0].open, true)
  const key = 'ab'.repeat(32)
  s.setBlocked('aaaaaaaa', [{ key, nick: 'Mallory', reason: 'user' }, { key: 'short' }])
  assert.deepEqual(s.list().rooms[0].blocked.map((b) => b.key), [key])
  s.forget('aaaaaaaa')
  assert.equal(s.list().rooms.length, 0)
})

test('invalid records are refused and a corrupt file does not crash', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pearup-sr-'))
  const file = path.join(dir, 'r.json')
  const s = createSavedRooms({ file })
  s.load()
  assert.throws(() => s.upsert({ id: 'x', invite: 'a' }))
  assert.throws(() => s.upsert({ id: 'aaaaaaaa' }))
  fs.writeFileSync(file, '{not json')
  const again = createSavedRooms({ file })
  assert.deepEqual(again.load().rooms, [])
  assert.ok(fs.existsSync(file + '.bad'))
})

test('a codec can encrypt the file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pearup-sr-'))
  const file = path.join(dir, 'r.json')
  const codec = {
    encode: (t) => Buffer.from(Buffer.from(t).map((b) => b ^ 0x5a)),
    decode: (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString()
  }
  const s = createSavedRooms({ file, codec })
  s.load()
  s.upsert(rec('aaaaaaaa'))
  assert.ok(!fs.readFileSync(file, 'utf8').includes('alpha'))
  const t = createSavedRooms({ file, codec })
  assert.equal(t.load().rooms.length, 1)
})
