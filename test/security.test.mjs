import test from 'node:test'
import assert from 'node:assert/strict'
import Hyperswarm from 'hyperswarm'
import b4a from 'b4a'
import { startTestnet, makePeer, joinedPair, newInvite } from './helpers.mjs'
import { deriveInviteKeys } from '../lib/invite.mjs'
import { makeProof } from '../lib/auth.mjs'
import { generateIdentity, signHello } from '../lib/identity.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ID = 'aaaaaaaaaaaaaaaa'

// A raw wire client: joins the room's topic without the app, optionally
// proving the secret (a malicious *member* who holds the invite).
async function rawClient (testnet, invite, { prove = false, secret = null, hello = false } = {}) {
  const ident = generateIdentity()
  const keys = deriveInviteKeys(invite)
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap })
  const state = { socket: null, closed: false, received: [], swarm }
  state.send = (obj) => state.socket && !state.socket.destroyed && state.socket.write((typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n')
  // a properly signed hello (the device identity step every member performs)
  state.hello = (id = ID, nick = 'raw') => state.send({
    ch: 'sys', t: 'hello', id, nick, ipk: ident.id,
    isig: signHello(ident, state.socket.handshakeHash, state.socket.publicKey, state.socket.remotePublicKey, id)
  })
  swarm.on('connection', (socket) => {
    state.socket = socket
    socket.on('error', () => {})
    socket.on('close', () => { state.closed = true })
    socket.on('data', (d) => state.received.push(d.toString()))
    if (prove) {
      socket.write(JSON.stringify({ ch: 'auth', t: 'proof', proof: makeProof(secret || keys.secret, socket.handshakeHash, socket.publicKey) }) + '\n')
    }
    if (prove && hello) state.hello()
  })
  swarm.join(keys.topic, { client: true, server: true })
  await swarm.flush()
  state.send = (obj) => state.socket && !state.socket.destroyed && state.socket.write((typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n')
  state.waitConnected = async (ms = 15000) => {
    const t = Date.now()
    while (!state.socket && Date.now() - t < ms) await sleep(50)
    assert.ok(state.socket, 'raw client never connected')
  }
  state.destroy = () => swarm.destroy()
  return state
}

async function withHonest (t, name = 'Ada') {
  const testnet = await startTestnet()
  const invite = newInvite()
  const a = makePeer(testnet, name)
  await a.send({ cmd: 'join', invite, nick: name, owner: true })
  t.after(async () => { await a.room.destroy(); await testnet.destroy() })
  return { testnet, invite, a }
}

test('wrong-secret peer is rejected: never joins the roster or reads chat', { timeout: 60000 }, async (t) => {
  const testnet = await startTestnet()
  const invite = newInvite()
  const a = makePeer(testnet, 'Ada')
  const m = makePeer(testnet, 'Mallory')
  t.after(async () => { await a.room.destroy(); await m.room.destroy(); await testnet.destroy() })
  await a.send({ cmd: 'join', invite, nick: 'Ada', owner: true })
  // same topic (same invite) but a different room secret
  await m.send({ cmd: 'join', invite, nick: 'Mallory', _secretOverride: 'not the secret' })
  const sec = await a.waitFor((e) => e.ev === 'security' && e.kind === 'wrong-secret', 20000, 'wrong-secret at Ada')
  assert.ok(sec)
  await a.send({ cmd: 'chat', text: 'top secret plans' })
  await sleep(1500)
  assert.equal(a.room.connections, 0)
  assert.equal(m.room.connections, 0)
  assert.ok(!m.events.some((e) => e.ev === 'chat'))
  const lastPeers = [...a.events].reverse().find((e) => e.ev === 'peers')
  assert.equal(lastPeers.peers.length, 1)
})

test('a peer that sends chat without proving the secret is dropped and ignored', { timeout: 60000 }, async (t) => {
  const { testnet, invite, a } = await withHonest(t)
  const atk = await rawClient(testnet, invite, { prove: false })
  t.after(() => atk.destroy())
  await atk.waitConnected()
  atk.send({ ch: 'chat', t: 'msg', from: ID, nick: 'evil', text: 'hello from outside', ts: 1 })
  atk.send({ ch: 'sys', t: 'hello', id: ID, nick: 'evil' })
  await sleep(1500)
  assert.ok(!a.events.some((e) => e.ev === 'chat'), 'chat from an unauthenticated peer must be ignored')
  assert.ok(atk.closed, 'unauthenticated peer must be disconnected')
  assert.ok(!atk.received.some((l) => l.includes('"t":"hello"')), 'no room info leaks before the proof')
})

test('a raw peer with a bad proof gets nothing and is disconnected', { timeout: 60000 }, async (t) => {
  const { testnet, invite, a } = await withHonest(t)
  const atk = await rawClient(testnet, invite, { prove: true, secret: b4a.alloc(32, 7) })
  t.after(() => atk.destroy())
  await atk.waitConnected()
  await a.waitFor((e) => e.ev === 'security' && e.kind === 'wrong-secret', 10000, 'wrong-secret')
  await sleep(500)
  assert.ok(atk.closed)
})

test('malformed, schema-invalid and oversized messages never crash the worker', { timeout: 60000 }, async (t) => {
  const { testnet, invite, a } = await withHonest(t)
  const atk = await rawClient(testnet, invite, { prove: true, hello: true })
  t.after(() => atk.destroy())
  await atk.waitConnected()
  await sleep(800)
  const junk = [
    'not json at all',
    '{"ch":"chat"',
    '[1,2,3]',
    'null',
    '"string"',
    JSON.stringify({ ch: 'chat', t: 'msg', from: ID, text: { toString: 'x' } }),
    JSON.stringify({ ch: 'chat', t: 'msg', from: ID, text: 'x'.repeat(50000) }), // within line cap, over chat cap
    JSON.stringify({ ch: 'sys', t: 'roster', from: ID, members: [null, 1, 'x', { id: {} }] }),
    JSON.stringify({ ch: 'call', t: 'signal', from: ID, to: ID, data: 'zzz' }),
    JSON.stringify({ ch: 'game', t: 'state', gameId: 'g', state: { phase: { nested: true } } }),
    JSON.stringify({ ch: 'game', g: 'chess', t: 'move', from: ID, gameId: 'g', move: 5 }),
    JSON.stringify({ ch: '__proto__', t: 'x', constructor: { prototype: { polluted: true } } }),
    '{"__proto__":{"polluted":true},"ch":"chat","t":"msg","from":"aaaaaaaaaaaaaaaa","text":"x"}'
  ]
  for (const j of junk) atk.send(j)
  await sleep(1000)
  assert.equal({}.polluted, undefined, 'prototype pollution')
  assert.ok(!a.events.some((e) => e.ev === 'chat' && e.from === ID && e.text.length > 2000))

  // the room still works: a valid message from the same peer goes through
  atk.send({ ch: 'chat', t: 'msg', from: ID, nick: 'ok', text: 'valid message', ts: 1, uid: 'u1' })
  const got = await a.waitFor((e) => e.ev === 'chat' && e.text === 'valid message', 10000, 'valid chat after junk')
  assert.equal(got.nick, 'ok')
  assert.ok(a.room.joined)

  // oversized line (> 64 KiB): peer is cut off and its key blocked
  atk.send('x'.repeat(200 * 1024))
  await a.waitFor((e) => e.ev === 'security' && e.kind === 'oversized', 10000, 'oversized detected')
  await sleep(500)
  assert.ok(atk.closed)
  assert.equal(a.room.blocked.length, 1)
  assert.ok(a.room.joined, 'worker survived')
})

test('flooding is rate-limited and the flooder is cut off', { timeout: 60000 }, async (t) => {
  const { testnet, invite, a } = await withHonest(t)
  const atk = await rawClient(testnet, invite, { prove: true, hello: true })
  t.after(() => atk.destroy())
  await atk.waitConnected()
  await sleep(800)
  const N = 3000
  for (let i = 0; i < N; i++) {
    if (!atk.socket || atk.socket.destroyed) break
    atk.send({ ch: 'chat', t: 'msg', from: ID, nick: 'flood', text: 'spam ' + i, ts: 1, uid: 'f' + i })
  }
  await a.waitFor((e) => e.ev === 'security' && e.kind === 'flood', 15000, 'flood detected')
  await sleep(500)
  const delivered = a.events.filter((e) => e.ev === 'chat' && e.nick === 'flood').length
  assert.ok(delivered < N / 4, `rate limit let ${delivered} of ${N} messages through`)
  assert.ok(delivered > 0)
  assert.ok(atk.closed, 'flooder is disconnected')
  assert.equal(a.room.blocked.length, 1)
  assert.ok(a.room.joined)
})

test('blocking a peer by key removes them and ignores them from then on', { timeout: 60000 }, async (t) => {
  const testnet = await startTestnet()
  const { a, b } = await joinedPair(testnet)
  t.after(async () => { await a.room.destroy(); await b.room.destroy(); await testnet.destroy() })

  const peers = [...a.events].reverse().find((e) => e.ev === 'peers').peers
  const gra = peers.find((p) => p.id === b.room.selfId)
  assert.match(gra.key, /^[0-9a-f]{64}$/)

  await a.send({ cmd: 'peer-block', id: gra.key })
  const blocked = await a.waitFor((e) => e.ev === 'blocked' && e.list.length === 1, 10000, 'blocked list')
  assert.equal(blocked.list[0].key, gra.key)
  assert.equal(blocked.list[0].nick, 'Grace')
  await a.waitFor((e) => e.ev === 'peers' && !e.peers.some((p) => p.id === b.room.selfId) && e.peers.length === 1, 10000, 'Grace removed')

  // she can't talk to Ada any more (and her chat is not shown)
  await b.send({ cmd: 'chat', text: 'are you there?' })
  await sleep(2000)
  assert.ok(!a.events.some((e) => e.ev === 'chat' && e.text === 'are you there?'))
  assert.equal(a.room.connections, 0)

  // unblock lets the key connect again
  await a.send({ cmd: 'peer-unblock', key: gra.key })
  await a.waitFor((e) => e.ev === 'blocked' && e.list.length === 0, 10000, 'unblocked')
})

test('a member cannot claim another device identity, and cannot skip the identity step', { timeout: 60000 }, async (t) => {
  const { testnet, invite, a } = await withHonest(t)
  const real = generateIdentity()

  // claims someone else's identity key but signs with its own
  const forger = await rawClient(testnet, invite, { prove: true })
  t.after(() => forger.destroy())
  await forger.waitConnected()
  const mine = generateIdentity()
  forger.send({
    ch: 'sys', t: 'hello', id: ID, nick: 'forger', ipk: real.id,
    isig: signHello(mine, forger.socket.handshakeHash, forger.socket.publicKey, forger.socket.remotePublicKey, ID)
  })
  await a.waitFor((e) => e.ev === 'security' && e.kind === 'bad-identity', 15000, 'forged identity detected')
  await sleep(500)
  assert.ok(forger.closed, 'the forger is disconnected')
  assert.ok(![...a.events].reverse().find((e) => e.ev === 'peers').peers.some((p) => p.nick === 'forger'))

  // chat before any hello: dropped and cut off (the forger is gone, so the only peer is the honest member)
  await forger.destroy()
  await sleep(500)
  const skipper = await rawClient(testnet, invite, { prove: true })
  t.after(() => skipper.destroy())
  await skipper.waitConnected()
  skipper.send({ ch: 'chat', t: 'msg', from: ID, nick: 'skip', text: 'no identity', ts: 1, uid: 'zz1' })
  await sleep(2500)
  assert.ok(skipper.closed)
  assert.ok(!a.events.some((e) => e.ev === 'chat' && e.text === 'no identity'))
})

test('rogue member cannot spoof chat, leaving, call signal, or quiz end as another peer', { timeout: 60000 }, async (t) => {
  const { signWire } = await import('../lib/identity.mjs')
  const testnet = await startTestnet()
  t.after(() => testnet.destroy())
  const { a, b, invite } = await joinedPair(testnet)
  t.after(() => Promise.all([a.room.destroy(), b.room.destroy()]))
  const graceId = b.room.selfId
  const adaId = a.room.selfId
  const roomId = [...a.events].reverse().find((e) => e.ev === 'status' && e.id).id

  // Start a Blitz Quiz hosted by Grace so we can test spoofed game/end
  await b.room.command({ cmd: 'game-start' })
  await a.waitFor((e) => e.ev === 'game' && e.state && e.state.phase === 'waiting', 15000, 'quiz started')
  const gameId = [...a.events].reverse().find((e) => e.ev === 'game').state.id

  // A third authenticated member (Mallory) joins with a raw swarm, authenticates to both Ada and Grace,
  // and tries to impersonate Grace on the wire.
  const mallory = generateIdentity()
  const keys = deriveInviteKeys(invite)
  const rogue = new Hyperswarm({ bootstrap: testnet.bootstrap })
  t.after(() => rogue.destroy())
  const malloryAppId = 'bbbbbbbbbbbbbbbb'
  const sockets = []
  rogue.on('connection', (socket) => {
    socket.on('error', () => {})
    sockets.push(socket)
    const send = (obj) => !socket.destroyed && socket.write(JSON.stringify(obj) + '\n')
    send({ ch: 'auth', t: 'proof', proof: makeProof(keys.secret, socket.handshakeHash, socket.publicKey) })
    send({
      ch: 'sys', t: 'hello', id: malloryAppId, nick: 'Mallory', wsig: 1,
      ipk: mallory.id, isig: signHello(mallory, socket.handshakeHash, socket.publicKey, socket.remotePublicKey, malloryAppId)
    })
  })
  rogue.join(keys.topic, { client: true, server: false })
  await a.waitFor((e) => e.ev === 'peers' && e.peers.some((p) => p.nick === 'Mallory'), 20000, 'Ada sees Mallory')

  const broadcast = (obj) => {
    const line = JSON.stringify(obj) + '\n'
    for (const s of sockets) if (!s.destroyed) s.write(line)
  }
  // 1. Spoofed chat (unsigned, and signed with Mallory's own key)
  broadcast({ ch: 'chat', t: 'msg', from: graceId, nick: 'Grace', text: 'spoofed-unsigned', ts: Date.now(), uid: 'sp1' })
  const spoofChat = { ch: 'chat', t: 'msg', from: graceId, nick: 'Grace', text: 'spoofed-signed', ts: Date.now(), uid: 'sp2' }
  broadcast({ ...spoofChat, wipk: mallory.id, wsig: signWire(mallory, roomId, spoofChat) })
  // 2. Spoofed sys/leaving
  broadcast({ ch: 'sys', t: 'leaving', from: graceId, ts: Date.now(), uid: 'sp3' })
  // 3. Spoofed call/signal
  broadcast({ ch: 'call', t: 'signal', from: graceId, to: adaId, data: { type: 'offer', sdp: 'fake' }, uid: 'sp4' })
  // 4. Spoofed game/end
  broadcast({ ch: 'game', t: 'end', gameId, from: graceId, reason: 'spoofed', uid: 'sp5' })

  await sleep(1500)
  assert.ok(!a.events.some((e) => e.ev === 'chat' && /spoofed/.test(e.text)), 'spoofed chat was dropped')
  assert.ok(!a.events.some((e) => e.ev === 'signal' && e.data?.sdp === 'fake'), 'spoofed call signal was dropped')
  assert.ok([...a.events].reverse().find((e) => e.ev === 'peers').peers.some((p) => p.id === graceId && p.online), 'Grace was not dropped by spoofed sys/leaving')
  assert.notEqual([...a.events].reverse().find((e) => e.ev === 'game').state.phase, 'aborted', 'quiz was not aborted by spoofed game/end')

  // Real chat from Grace still gets through
  await b.room.command({ cmd: 'chat', text: 'really grace' })
  await a.waitFor((e) => e.ev === 'chat' && e.text === 'really grace', 10000, 'real signed chat arrives')
})
