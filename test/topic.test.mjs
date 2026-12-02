import test from 'node:test'
import assert from 'node:assert/strict'
import b4a from 'b4a'
import { roomTopic, normalizeRoomCode, TOPIC_NAMESPACE } from '../lib/topic.mjs'
import crypto from 'hypercore-crypto'

test('topic is a 32-byte buffer', () => {
  const t = roomTopic('pear-x7k2q9')
  assert.equal(t.byteLength, 32)
})

test('topic is deterministic and ignores case/whitespace', () => {
  assert.ok(b4a.equals(roomTopic('Pear-ABC'), roomTopic('  pear-abc ')))
})

test('different codes give different topics', () => {
  assert.ok(!b4a.equals(roomTopic('pear-a'), roomTopic('pear-b')))
})

test('topic is the hash of the namespaced code', () => {
  const expected = crypto.hash(b4a.from(TOPIC_NAMESPACE + 'pear-abc'))
  assert.ok(b4a.equals(roomTopic('pear-abc'), expected))
})

test('long arbitrary phrases work (old discoveryKey call threw here)', () => {
  assert.throws(() => crypto.discoveryKey(b4a.from('peartalk/v1/room/pear-abc')), /32 byte/)
  assert.equal(roomTopic('a much longer room phrase with spaces 🍐').byteLength, 32)
})

test('empty code is rejected', () => {
  assert.throws(() => roomTopic('   '), /required/)
  assert.equal(normalizeRoomCode(null), '')
})
