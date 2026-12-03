// Regression tests for the "0 peers while messages still arrive" report:
// leave/rejoin with a new nickname, a device that drops without a goodbye
// (phone hotspot lost), the member limit after both, and chess meanwhile.
import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestnet, makePeer, newInvite } from './helpers.mjs'
import { createRoomManager } from '../lib/room-manager.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const last = (p, ev) => [...p.events].reverse().find((e) => e.ev === ev)
const nicks = (p) => last(p, 'peers').peers.map((m) => m.nick)
const onlineNicks = (p) => last(p, 'peers').peers.filter((m) => m.online).map((m) => m.nick)

function manager (testnet) {
  const events = []
  const mgr = createRoomManager({
    emit: (ev, d = {}) => events.push({ ev, ...d }),
    swarmOptions: { bootstrap: testnet.bootstrap },
    flushTimeout: 2000,
    testHooks: true
  })
  return { mgr, events }
}

async function until (fn, ms = 20000, label = 'condition') {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (fn()) return } catch {}
    await sleep(100)
  }
  throw new Error('timed out: ' + label)
}

test('leave and rejoin with a new nickname: roster, peer count, limit, chess', { timeout: 120000 }, async (t) => {
  const testnet = await startTestnet()
  const invite = newInvite()
  const a = makePeer(testnet, 'GitDif')
  const { mgr, events } = manager(testnet)
  t.after(async () => { await a.room.destroy(); await mgr.destroy(); await testnet.destroy() })

  await a.send({ cmd: 'join', invite, nick: 'GitDif', owner: true, name: 'Chess1632', max: 2 })
  await mgr.command({ cmd: 'join', invite, nick: 'kkon' })
  const roomId = events.find((e) => e.ev === 'room-opened').room
  await until(() => nicks(a).includes('kkon'), 20000, 'kkon in roster')
  assert.equal(last(a, 'status').peerCount, 1)

  // kkon leaves: slot freed, gone from the list
  await mgr.command({ cmd: 'leave', room: roomId })
  await until(() => !nicks(a).includes('kkon'), 10000, 'kkon removed')
  assert.equal(last(a, 'status').peerCount, 0)

  // same invite, a different name (like scanning the saved room again)
  await mgr.command({ cmd: 'join', invite, nick: 'kkon2' })
  await until(() => onlineNicks(a).includes('kkon2'), 20000, 'kkon2 in roster')
  assert.deepEqual(nicks(a).sort(), ['GitDif', 'kkon2'])
  assert.equal(last(a, 'status').peerCount, 1)
  assert.equal(last(a, 'status').max, 2)
  assert.ok(!events.some((e) => e.ev === 'room-full'), 'rejoining must not be turned away')

  // chat flows and the roster agrees with it
  await mgr.command({ cmd: 'chat', text: 'hi from kkon2', room: roomId })
  await a.waitFor((e) => e.ev === 'chat' && e.nick === 'kkon2', 10000, 'chat')

  // chess: the challenge from kkon2 shows up at GitDif, who can see an opponent
  const kk = last(a, 'peers').peers.find((m) => m.nick === 'kkon2')
  const invited = a.waitFor((e) => e.ev === 'chess' && e.invite && e.invite.from === kk.id, 10000, 'chess invite')
  await mgr.command({ cmd: 'chess-invite', to: a.room.selfId, room: roomId })
  assert.equal((await invited).invite.nick, 'kkon2')
})

test('a rejoining device with the same identity is not counted twice', { timeout: 120000 }, async (t) => {
  const testnet = await startTestnet()
  const invite = newInvite()
  const a = makePeer(testnet, 'A')
  const b = makePeer(testnet, 'B')
  t.after(async () => { await a.room.destroy(); await b.room.destroy(); await testnet.destroy() })
  await a.send({ cmd: 'join', invite, nick: 'GitDif', owner: true, name: 'R', max: 2 })
  await b.send({ cmd: 'join', invite, nick: 'kkon' })
  await until(() => onlineNicks(a).includes('kkon'), 20000, 'kkon')
  // the link is cut on both ends; the swarm reconnects the same device
  for (const s of [...b.room.swarm.connections]) s.destroy()
  await until(() => last(a, 'peers').peers.some((m) => m.nick === 'kkon' && !m.online), 5000, 'brief offline state').catch(() => {})
  await until(() => onlineNicks(a).includes('kkon') && a.room.connections === 1, 40000, 'reconnected')
  assert.deepEqual(onlineNicks(a).sort(), ['GitDif', 'kkon'])
  assert.equal(last(a, 'status').peerCount, 1)
  assert.ok(!b.events.some((e) => e.ev === 'room-full'))
  b.room.command({ cmd: 'chat', text: 'still here' })
  await a.waitFor((e) => e.ev === 'chat' && e.text === 'still here', 10000, 'chat after reconnect')
})

test('a device that drops without a goodbye shows as offline and frees its slot', { timeout: 120000 }, async (t) => {
  const testnet = await startTestnet()
  const invite = newInvite()
  const a = makePeer(testnet, 'A')
  const b = makePeer(testnet, 'B')
  const c = makePeer(testnet, 'C')
  t.after(async () => {
    for (const p of [a, b, c]) { try { await p.room.destroy() } catch {} }
    await testnet.destroy()
  })
  await a.send({ cmd: 'join', invite, nick: 'GitDif', owner: true, name: 'R', max: 2 })
  await b.send({ cmd: 'join', invite, nick: 'kkon' })
  await until(() => onlineNicks(a).includes('kkon'), 20000, 'kkon')
  const bId = b.room.selfId

  // start a chess game, then B's network disappears (no leaving notice)
  const invited = b.waitFor((e) => e.ev === 'chess' && e.invite, 10000, 'invite')
  await a.send({ cmd: 'chess-invite', to: bId, color: 'w' })
  await invited
  await b.send({ cmd: 'chess-accept' })
  await a.waitFor((e) => e.ev === 'chess' && e.session, 10000, 'session')
  await b.room.swarm.destroy()

  await until(() => last(a, 'peers').peers.some((m) => m.nick === 'kkon' && m.online === false), 15000, 'kkon offline')
  assert.equal(last(a, 'status').peerCount, 0, 'offline peers are not counted as online')
  assert.equal(last(a, 'status').offlineCount, 1)
  assert.equal(last(a, 'chess').session.opponentOnline, false, 'chess shows the opponent as disconnected')
  const refused = a.waitForNext((e) => e.ev === 'toast' && /disconnected/.test(e.text), 5000, 'move refused')
  await a.send({ cmd: 'chess-move', move: { from: 'e2', to: 'e4' } })
  await refused
  assert.equal(a.room.chess.ply, 0, 'no move is made against an absent opponent')

  // the dropped device no longer blocks the room: a newcomer fits (limit 2)
  await c.send({ cmd: 'join', invite, nick: 'kkon2' })
  await until(() => onlineNicks(a).includes('kkon2'), 20000, 'kkon2 admitted')
  assert.ok(!c.events.some((e) => e.ev === 'room-full'), 'newcomer admitted because the dropped peer does not count')
  assert.equal(last(a, 'status').peerCount, 1)
})

test('a turned-away joiner sees one "room full" notice and no "left" noise', { timeout: 120000 }, async (t) => {
  const testnet = await startTestnet()
  const invite = newInvite()
  const a = makePeer(testnet, 'A')
  const b = makePeer(testnet, 'B')
  const c = makePeer(testnet, 'C')
  t.after(async () => {
    for (const p of [a, b, c]) { try { await p.room.destroy() } catch {} }
    await testnet.destroy()
  })
  await a.send({ cmd: 'join', invite, nick: 'GitDif', owner: true, name: 'R', max: 2 })
  await b.send({ cmd: 'join', invite, nick: 'kkon2' })
  await until(() => onlineNicks(a).includes('kkon2'), 20000, 'kkon2')
  await c.send({ cmd: 'join', invite, nick: 'third' })
  await c.waitFor((e) => e.ev === 'room-full', 20000, 'room-full')
  await sleep(2500)
  assert.equal(c.events.filter((e) => e.ev === 'room-full').length, 1)
  const noise = c.events.filter((e) => e.ev === 'toast' && /\bis full\b|Room is full|\bleft\b|lost connection/.test(e.text))
  assert.deepEqual(noise.map((e) => e.text), [], 'no duplicate full toast and no "X left" for a rejected join')
  // the members are undisturbed
  assert.deepEqual(onlineNicks(a).sort(), ['GitDif', 'kkon2'])
  assert.equal(last(a, 'status').peerCount, 1)
})
