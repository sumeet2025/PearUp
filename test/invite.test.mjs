import test from 'node:test'
import assert from 'node:assert/strict'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import {
  generateInvite, parseInvite, inviteLink, deriveInviteKeys, deriveShortKeys, resolveJoin,
  suggestWord, roomLabel, _setKdfParamsForTests, KDF
} from '../lib/invite.mjs'

_setKdfParamsForTests({ ops: 1, mem: 8 * 1024 * 1024 })

test('default invite is 6 random BIP39 words; high security is 12 with a valid checksum', () => {
  const std = generateInvite()
  assert.equal(std.words.length, 6)
  assert.equal(std.mode, 'standard')
  assert.ok(std.words.every((w) => wordlist.includes(w)))
  const high = generateInvite('high')
  assert.equal(high.words.length, 12)
  assert.equal(high.mode, 'high')
  assert.equal(parseInvite(high.phrase).ok, true)
})

test('words are uniformly random: 3000 invites never repeat and use the whole list', () => {
  const seen = new Set()
  const used = new Set()
  for (let i = 0; i < 3000; i++) {
    const g = generateInvite()
    seen.add(g.phrase)
    g.words.forEach((w) => used.add(w))
  }
  assert.equal(seen.size, 3000)
  assert.ok(used.size > 1500) // 18000 draws over 2048 words
})

test('parsing is case-insensitive and accepts spaces, hyphens and pearup:// links', () => {
  const g = generateInvite()
  const variants = [
    g.phrase,
    g.phrase.toUpperCase(),
    g.words.join('-'),
    '  ' + g.words.join('  ') + '\n',
    g.words.join(', '),
    inviteLink(g.phrase),
    inviteLink(g.phrase).toUpperCase()
  ]
  for (const v of variants) {
    const r = parseInvite(v)
    assert.equal(r.ok, true, v)
    assert.equal(r.phrase, g.phrase)
  }
  assert.equal(inviteLink(g.phrase), 'pearup://join/' + g.words.join('-'))
})

test('typos: unknown words are pinpointed with a suggestion', () => {
  const g = generateInvite()
  const words = [...g.words]
  words[2] = 'abandn'
  const r = parseInvite(words.join(' '))
  assert.equal(r.ok, false)
  assert.equal(r.code, 'unknown-word')
  assert.equal(r.index, 2)
  assert.match(r.error, /Word 3/)
  assert.match(r.error, /did you mean "abandon"/)
  assert.equal(suggestWord('wekend'), 'weekend')
})

test('wrong word counts and empty input give clear errors', () => {
  assert.equal(parseInvite('').code, 'empty')
  const four = generateInvite().words.slice(0, 4).join(' ')
  const r = parseInvite(four)
  assert.equal(r.code, 'length')
  assert.match(r.error, /6 words/)
})

test('12-word invites verify the BIP39 checksum', () => {
  const bad = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon'
  const r = parseInvite(bad)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'checksum')
  // 6-word invites have no checksum: any 6 list words are a valid invite
  assert.equal(parseInvite('abandon abandon abandon abandon abandon abandon').ok, true)
})

test('topic and secret are derived with distinct namespaces and are deterministic', () => {
  const g = generateInvite()
  const k1 = deriveInviteKeys(g.phrase)
  const k2 = deriveInviteKeys(g.words.join('  '))
  assert.equal(k1.topic.length, 32)
  assert.equal(k1.secret.length, 32)
  assert.deepEqual(k1.topic, k2.topic)
  assert.deepEqual(k1.secret, k2.secret)
  assert.notDeepEqual(k1.topic, k1.secret)
  const other = deriveInviteKeys(generateInvite().phrase)
  assert.notDeepEqual(k1.topic, other.topic)
  assert.notDeepEqual(k1.secret, other.secret)
  assert.equal(roomLabel(k1.topic).length, 8)
})

test('the real KDF parameters are slow (about half a second) and memory-hard', () => {
  assert.ok(KDF.mem >= 128 * 1024 * 1024)
  _setKdfParamsForTests(null) // real parameters
  const t = Date.now()
  deriveInviteKeys(generateInvite().phrase)
  const ms = Date.now() - t
  _setKdfParamsForTests({ ops: 1, mem: 8 * 1024 * 1024 })
  assert.ok(ms >= 150, `KDF took only ${ms} ms`)
})

test('short codes only work when explicitly allowed', () => {
  assert.equal(resolveJoin({ room: 'pear-1234' }).code, 'short-not-allowed')
  assert.equal(resolveJoin({ code: 'pear-1234' }).ok, false)
  const ok = resolveJoin({ code: 'Pear-1234', allowShort: true })
  assert.equal(ok.ok, true)
  assert.equal(ok.kind, 'short')
  assert.deepEqual(ok.keys.topic, deriveShortKeys('pear-1234').topic)
  assert.equal(resolveJoin({}).code, 'empty')
  const inv = generateInvite()
  assert.equal(resolveJoin({ invite: inv.phrase }).kind, 'invite')
  assert.equal(resolveJoin({ invite: 'not an invite' }).ok, false)
})
