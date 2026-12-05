import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import './helpers.mjs'
import { generateIdentity } from '../lib/identity.mjs'
import { generateInvite, deriveInviteKeys, inviteLink, resolveJoin, ticketFromLink } from '../lib/invite.mjs'
import { makeGenesis, makeInviteNote, makeRecord, signRekey, verifyRekey, newRoomKey, mayRekey, evaluateTree, recordId } from '../lib/tree.mjs'
import { validateEnvelope } from '../lib/protocol.mjs'
import { createSavedRooms } from '../lib/saved-rooms.mjs'

test('invite links carry the signed ticket; expired or mismatched tickets are refused before connecting', () => {
  const owner = generateIdentity()
  const g = makeGenesis(owner)
  const inv = generateInvite()
  const note = makeInviteNote(owner, g.b.room, deriveInviteKeys(inv.phrase))
  const link = inviteLink(inv.phrase, note)
  assert.ok(link.length < 1200, 'fits in a QR code')
  assert.equal(ticketFromLink(link).b.kh, note.b.kh)
  const ok = resolveJoin({ invite: link })
  assert.equal(ok.ok, true)
  assert.equal(ok.ticket.b.room, g.b.room)
  // words that don't belong to the ticket
  const other = inviteLink(generateInvite().phrase, note)
  assert.equal(resolveJoin({ invite: other }).code, 'ticket')
  // expired
  const old = makeInviteNote(owner, g.b.room, deriveInviteKeys(inv.phrase), { ts: Date.now() - 10 * 86400e3 })
  assert.equal(resolveJoin({ invite: inviteLink(inv.phrase, old) }).code, 'expired')
  // a tampered ticket is ignored (plain words still work)
  const bad = link.replace(/\?t=(.{10})/, '?t=AAAAAAAAAA')
  assert.equal(ticketFromLink(bad), null)
})

test('protocol: tree, gate, rekey and upgrade messages are schema-checked', () => {
  const owner = generateIdentity()
  const g = makeGenesis(owner)
  assert.equal(validateEnvelope({ ch: 'tree', t: 'recs', recs: [g, { b: { t: 'nope' }, s: 'x' }] }).recs.length, 1)
  assert.equal(validateEnvelope({ ch: 'tree', t: 'recs', recs: new Array(41).fill(g) }), null, 'chunk cap')
  assert.equal(validateEnvelope({ ch: 'tree', t: 'have', n: 1, h: 'zz' }), null)
  const n = { v: 4, room: g.b.room, epoch: 2, key: newRoomKey(), by: owner.id, ts: Date.now(), why: '' }
  const msg = validateEnvelope({ ch: 'sys', t: 'rekey', n, s: signRekey(owner, n), extra: 1 })
  assert.ok(msg && verifyRekey(msg.n, msg.s))
  assert.equal(verifyRekey({ ...msg.n, epoch: 3 }, msg.s), false)
  assert.equal(validateEnvelope({ ch: 'sys', t: 'rekey', n: { ...n, why: 'nothex' }, s: msg.s }), null)
  assert.equal(validateEnvelope({ ch: 'gate', t: 'redeem', rec: g }), null, 'only join records can be redeemed')
  assert.equal(validateEnvelope({ ch: 'gate', t: 'ticket', room: g.b.room, key: 'short', epoch: 1, owner: owner.id }), null)
})

test('rekey permission: owner and admins always; a member only right after its own prune', () => {
  const owner = generateIdentity()
  const g = makeGenesis(owner, { ts: 1 })
  const room = g.b.room
  const recs = [g]
  const a = generateIdentity()
  const b = generateIdentity()
  recs.push(makeRecord(owner, room, 'adopt', { target: a.id }, 2))
  recs.push(makeRecord(owner, room, 'adopt', { target: b.id }, 3))
  let st = evaluateTree(recs, { room })
  assert.equal(mayRekey(st, owner.id, ''), true)
  assert.equal(mayRekey(st, a.id, ''), false)
  const p = makeRecord(owner, room, 'prune', { target: b.id, branch: false, spam: false, keep: [] }, 4)
  recs.push(p)
  st = evaluateTree(recs, { room })
  assert.equal(mayRekey(st, a.id, recordId(p.b)), false, 'not their prune')
  assert.equal(mayRekey(st, owner.id, recordId(p.b)), true)
  assert.equal(mayRekey(st, b.id, ''), false, 'removed members never')
})

test('saved rooms keep invite-tree rooms: key, epoch, previous keys and records', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pearup-tree-'))
  const file = path.join(dir, 'rooms.json')
  const owner = generateIdentity()
  const g = makeGenesis(owner, { name: 'Saved' })
  const tree = { room: g.b.room, key: newRoomKey(), epoch: 3, owner: owner.id, records: [g, { junk: true }], prev: [{ epoch: 2, topic: 'a'.repeat(64), secret: 'b'.repeat(64) }] }
  const store = createSavedRooms({ file })
  await store.load()
  await store.upsert({ id: g.b.room, name: 'Saved', kind: 'tree', invite: '', tree })
  const store2 = createSavedRooms({ file })
  const snap = await store2.load()
  const r = snap.rooms[0]
  assert.equal(r.kind, 'tree')
  assert.equal(r.tree.key, tree.key)
  assert.equal(r.tree.epoch, 3)
  assert.equal(r.tree.records.length, 1, 'malformed records are dropped')
  assert.equal(r.tree.prev[0].epoch, 2)
  await store2.setTree(g.b.room, { ...tree, epoch: 4, records: [g] })
  assert.equal(store2.list().rooms[0].tree.epoch, 4)
  // a tree record for another room id is refused
  await assert.rejects(store2.upsert({ id: 'deadbeef', kind: 'tree', invite: '', tree }))
  fs.rmSync(dir, { recursive: true, force: true })
})
