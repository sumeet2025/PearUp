import test from 'node:test'
import assert from 'node:assert/strict'
import { validateEnvelope, cleanRoomName, cleanMax, MAX_CHAT } from '../lib/protocol.mjs'
import { makeProof, verifyProof } from '../lib/auth.mjs'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'

const ID = '0123456789abcdef'
const ID2 = 'fedcba9876543210'

test('valid messages are rebuilt with only whitelisted fields', () => {
  const m = validateEnvelope({ ch: 'chat', t: 'msg', from: ID, nick: 'Ada', text: 'hi', ts: 5, uid: 'abc', evil: { x: 1 }, __proto__: { y: 1 } })
  assert.deepEqual(m, { ch: 'chat', t: 'msg', uid: 'abc', from: ID, nick: 'Ada', text: 'hi', ts: 5 })
})

test('malformed envelopes are rejected', () => {
  const bad = [
    null, 5, 'x', [], {}, { ch: 'chat' }, { ch: 'nope', t: 'x' },
    { ch: 'chat', t: 'msg', from: 'not-an-id', text: 'hi' },
    { ch: 'chat', t: 'msg', from: ID, text: 42 },
    { ch: 'chat', t: 'msg', from: ID, text: '' },
    { ch: 'chat', t: 'msg', from: ID, text: 'x'.repeat(MAX_CHAT + 1) },
    { ch: 'chat', t: 'msg', from: ID, text: 'hi', uid: { a: 1 } },
    { ch: 'sys', t: 'roster', from: ID, members: 'nope' },
    { ch: 'sys', t: 'roster', from: ID, members: new Array(65).fill({ id: ID, nick: 'a' }) },
    { ch: 'call', t: 'signal', from: ID, to: ID2, data: { kind: 'offer', sdp: 'x'.repeat(40000) } },
    { ch: 'call', t: 'signal', from: ID, to: ID2, data: { kind: 'who-knows' } },
    { ch: 'call', t: 'signal', from: ID, data: { kind: 'ice', candidate: null } },
    { ch: 'game', g: 'chess', t: 'move', from: ID, gameId: 'g1', ply: 'a', move: {}, fen: 'x', san: 'e4' },
    { ch: 'game', t: 'action', from: ID, gameId: 'g', action: { kind: 'answer', index: 99 } },
    { ch: 'game', t: 'state', gameId: 'g', state: { phase: 5 } }
  ]
  for (const b of bad) assert.equal(validateEnvelope(b), null, JSON.stringify(b)?.slice(0, 80))
})

test('control characters are stripped and nicknames are capped', () => {
  const m = validateEnvelope({ ch: 'chat', t: 'msg', from: ID, nick: 'A'.repeat(100) + '\u0000', text: 'a\u0007b' })
  assert.equal(m.nick.length, 32)
  assert.equal(m.text, 'ab')
})

test('roster, hello, full and chess moves validate', () => {
  assert.ok(validateEnvelope({ ch: 'sys', t: 'roster', from: ID, members: [{ id: ID, nick: 'a', inCall: true, kind: 'video' }], ts: 1 }))
  const IPK = 'a'.repeat(64)
  const ISIG = 'b'.repeat(128)
  assert.equal(validateEnvelope({ ch: 'sys', t: 'hello', id: ID, nick: 'a' }), null, 'hello without a device identity is refused')
  const h = validateEnvelope({ ch: 'sys', t: 'hello', id: ID, ipk: IPK, isig: ISIG, nick: 'a', name: '  My room  ', max: 4 })
  assert.equal(h.ipk, IPK)
  assert.equal(h.name, 'My room')
  assert.equal(h.max, 4)
  assert.equal(validateEnvelope({ ch: 'sys', t: 'full', max: 2, name: 'x' }).max, 2)
  assert.ok(validateEnvelope({ ch: 'game', g: 'chess', t: 'move', from: ID, to: ID2, gameId: 'g1', ply: 1, move: { from: 'e2', to: 'e4' }, fen: 'f', san: 'e4' }))
})

test('room name and member limit are sanitised', () => {
  assert.equal(cleanRoomName('x'.repeat(200)).length, 48)
  assert.equal(cleanRoomName(5), '')
  assert.equal(cleanMax(1), 8)
  assert.equal(cleanMax(2), 2)
  assert.equal(cleanMax(1000), 8)
  assert.equal(cleanMax('3'), 8)
})

test('auth proofs bind the secret, the connection and the sender', () => {
  const secret = crypto.randomBytes(32)
  const hh = crypto.randomBytes(64)
  const pkA = crypto.randomBytes(32)
  const pkB = crypto.randomBytes(32)
  const proof = makeProof(secret, hh, pkA)
  assert.equal(verifyProof(secret, hh, pkA, proof), true)
  assert.equal(verifyProof(crypto.randomBytes(32), hh, pkA, proof), false) // wrong secret
  assert.equal(verifyProof(secret, crypto.randomBytes(64), pkA, proof), false) // other connection
  assert.equal(verifyProof(secret, hh, pkB, proof), false) // reflected / other sender
  assert.equal(verifyProof(secret, hh, pkA, 'zz'), false)
  assert.equal(verifyProof(secret, hh, pkA, undefined), false)
  assert.equal(verifyProof(secret, hh, pkA, proof.slice(0, 62) + '00'), false)
})

test('tree delta-sync envelopes (have with d:1, ids, want) validate and reject malformed ids', () => {
  const h = 'a'.repeat(64)
  const id = 'b'.repeat(32)
  assert.deepEqual(validateEnvelope({ ch: 'tree', t: 'have', n: 5, h, d: 1 }), { ch: 'tree', t: 'have', n: 5, h, d: 1 })
  assert.deepEqual(validateEnvelope({ ch: 'tree', t: 'have', n: 5, h }), { ch: 'tree', t: 'have', n: 5, h })
  assert.deepEqual(validateEnvelope({ ch: 'tree', t: 'ids', ids: [id] }), { ch: 'tree', t: 'ids', ids: [id] })
  assert.deepEqual(validateEnvelope({ ch: 'tree', t: 'want', ids: [id] }), { ch: 'tree', t: 'want', ids: [id] })
  assert.equal(validateEnvelope({ ch: 'tree', t: 'ids', ids: ['not-hex'] }), null)
  assert.equal(validateEnvelope({ ch: 'tree', t: 'want', ids: Array(501).fill(id) }), null)
})
