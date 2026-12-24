// Device identity, local blocks that survive rejoining, owner bans, and key rotation.
import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestnet, makePeer, newInvite } from './helpers.mjs'
import { createRoomManager } from '../lib/room-manager.mjs'
import { resolveJoin } from '../lib/invite.mjs'
import { generateIdentity, signBans, signRotate } from '../lib/identity.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const last = (p, ev) => [...p.events].reverse().find((e) => e.ev === ev)
const peerByNick = (p, nick) => last(p, 'peers')?.peers.find((m) => m.nick === nick)
const sees = (p, nick) => !!peerByNick(p, nick)?.online
const everSaw = (p, nick) => p.events.some((e) => e.ev === 'peers' && e.peers.some((m) => m.nick === nick))

async function until (fn, ms = 20000, label = 'condition') {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (fn()) return } catch {}
    await sleep(100)
  }
  throw new Error('timed out: ' + label)
}

async function destroyAll (peers, testnet) {
  for (const p of peers) { try { await p.room.destroy() } catch {} }
  await testnet.destroy()
}

test('a local block follows the device identity: it survives rejoin, a new name and a restart', { timeout: 120000 }, async (t) => {
  const testnet = await startTestnet()
  const invite = newInvite()
  const idB = generateIdentity()
  const a = makePeer(testnet, 'A')
  const b = makePeer(testnet, 'B', { identity: idB })
  const live = [a, b]
  t.after(() => destroyAll(live, testnet))
  await a.send({ cmd: 'join', invite, nick: 'user3', owner: true })
  await b.send({ cmd: 'join', invite, nick: 'user4' })
  await until(() => sees(a, 'user4'), 20000, 'user4 seen')
  const entry = peerByNick(a, 'user4')
  assert.equal(entry.ident, idB.id, 'the peer is known by its device identity')

  // user3 blocks user4
  await a.send({ cmd: 'peer-block', id: entry.key })
  const blocked = await a.waitFor((e) => e.ev === 'blocked' && e.list.length === 1, 10000, 'blocked list')
  assert.equal(blocked.list[0].key, idB.id, 'the block is keyed by identity, not by connection key')
  await until(() => !sees(a, 'user4'), 10000, 'user4 gone')

  // user4 leaves and comes back with the same link, a new name, a fresh connection
  await b.room.destroy()
  const b2 = makePeer(testnet, 'B2', { identity: idB })
  live.push(b2)
  await b2.send({ cmd: 'join', invite, nick: 'user4-again' })
  await sleep(6000)
  b2.room.command({ cmd: 'chat', text: 'can you read this?' })
  await sleep(2500)
  assert.ok(!everSaw(a, 'user4-again'), 'the returning device never appears')
  assert.ok(!a.events.some((e) => e.ev === 'chat' && e.text === 'can you read this?'), 'its messages are not shown')
  assert.equal(a.room.connections, 0)

  // user3 restarts the app: the saved block list is applied again
  await a.room.destroy()
  const a2 = makePeer(testnet, 'A2')
  live.push(a2)
  await a2.send({ cmd: 'join', invite, nick: 'user3', blocked: blocked.list, saved: true })
  await sleep(6000)
  assert.ok(!everSaw(a2, 'user4-again'))
  assert.ok(!sees(a2, 'user4-again'))

  // and the block can be undone
  await a2.send({ cmd: 'peer-unblock', key: idB.id })
  assert.deepEqual(a2.room.blocked, [])
  await b2.room.destroy()
  const b3 = makePeer(testnet, 'B3', { identity: idB })
  live.push(b3)
  await b3.send({ cmd: 'join', invite, nick: 'user4-back' })
  await until(() => sees(a2, 'user4-back'), 40000, 'unblocked device can connect again')
})

test('an owner ban is enforced by every member, survives rejoin under a new name, and can be undone', { timeout: 180000 }, async (t) => {
  const testnet = await startTestnet()
  const invite = newInvite()
  const idV = generateIdentity()
  const o = makePeer(testnet, 'O')
  const m1 = makePeer(testnet, 'M1')
  const m2 = makePeer(testnet, 'M2')
  const v = makePeer(testnet, 'V', { identity: idV })
  const live = [o, m1, m2, v]
  t.after(() => destroyAll(live, testnet))
  await o.send({ cmd: 'join', invite, nick: 'owner', owner: true, name: 'Big room', max: 32 })
  for (const [p, n] of [[m1, 'user2'], [m2, 'user3'], [v, 'user4']]) await p.send({ cmd: 'join', invite, nick: n })
  await until(() => ['user2', 'user3', 'user4'].every((n) => sees(o, n)), 30000, 'owner sees everyone')
  await until(() => sees(m1, 'user4') && sees(m2, 'user4'), 30000, 'members see user4')
  assert.equal(peerByNick(m1, 'owner').isOwner, true, 'members know who the owner is')
  assert.equal(last(o, 'status').iAmOwner, true)

  // a non-owner cannot ban
  const denied = m1.waitForNext((e) => e.ev === 'toast' && /Only the room owner/.test(e.text), 5000, 'denied')
  await m1.send({ cmd: 'peer-ban', id: peerByNick(m1, 'user4').key })
  await denied
  assert.ok(sees(o, 'user4'))

  // the owner bans user4
  await o.send({ cmd: 'peer-ban', id: peerByNick(o, 'user4').key })
  await v.waitFor((e) => e.ev === 'removed', 20000, 'user4 told they were removed')
  await until(() => !sees(m1, 'user4') && !sees(m2, 'user4') && !sees(o, 'user4'), 20000, 'user4 gone everywhere')
  await until(() => m1.room.bans.includes(idV.id) && m2.room.bans.includes(idV.id), 20000, 'members hold the ban list')

  // user4 comes back with the same link, a different name: refused again, with the reason
  const v2 = makePeer(testnet, 'V2', { identity: idV })
  live.push(v2)
  await v2.send({ cmd: 'join', invite, nick: 'user4-again' })
  await v2.waitFor((e) => e.ev === 'removed', 30000, 'removed again on rejoin')
  v2.events.length = 0
  assert.ok(!everSaw(o, 'user4-again') && !everSaw(m1, 'user4-again') && !everSaw(m2, 'user4-again'))

  // the owner goes offline: members alone still refuse the banned identity
  await o.room.destroy()
  await until(() => !sees(m1, 'owner'), 20000, 'owner gone')
  const v3 = makePeer(testnet, 'V3', { identity: idV })
  live.push(v3)
  await v3.send({ cmd: 'join', invite, nick: 'user4-third' })
  await v3.waitFor((e) => e.ev === 'removed', 30000, 'members enforce without the owner')
  assert.ok(!everSaw(m1, 'user4-third') && !everSaw(m2, 'user4-third'))
})

test('the owner can unban', { timeout: 120000 }, async (t) => {
  const testnet = await startTestnet()
  const invite = newInvite()
  const idV = generateIdentity()
  const o = makePeer(testnet, 'O')
  const v = makePeer(testnet, 'V', { identity: idV })
  const live = [o, v]
  t.after(() => destroyAll(live, testnet))
  await o.send({ cmd: 'join', invite, nick: 'owner', owner: true, name: 'R', max: 8 })
  await v.send({ cmd: 'join', invite, nick: 'guest' })
  await until(() => sees(o, 'guest'), 20000, 'guest seen')
  await o.send({ cmd: 'peer-ban', id: peerByNick(o, 'guest').key })
  await v.waitFor((e) => e.ev === 'removed', 20000, 'removed')
  assert.deepEqual(o.room.bans, [idV.id])
  await o.send({ cmd: 'peer-unban', key: idV.id })
  assert.deepEqual(o.room.bans, [])
  const v2 = makePeer(testnet, 'V2', { identity: idV })
  live.push(v2)
  await v2.send({ cmd: 'join', invite, nick: 'guest-back' })
  await until(() => sees(o, 'guest-back'), 40000, 'unbanned device can join again')
})

test('ban lists and key-change notices not signed by the owner are ignored', { timeout: 120000 }, async (t) => {
  const testnet = await startTestnet()
  const invite = newInvite()
  const roomId = resolveJoin({ invite }).id
  const idM1 = generateIdentity()
  const o = makePeer(testnet, 'O')
  const m1 = makePeer(testnet, 'M1', { identity: idM1 })
  const m2 = makePeer(testnet, 'M2')
  const v = makePeer(testnet, 'V')
  t.after(() => destroyAll([o, m1, m2, v], testnet))
  await o.send({ cmd: 'join', invite, nick: 'owner', owner: true, name: 'R', max: 8 })
  for (const [p, n] of [[m1, 'mallory'], [m2, 'user3'], [v, 'user4']]) await p.send({ cmd: 'join', invite, nick: n })
  await until(() => sees(m2, 'user4') && sees(m2, 'mallory') && sees(m1, 'user3') && sees(m1, 'user4'), 30000, 'everyone connected')
  const ownerKey = peerByNick(m2, 'owner').ident
  const victim = peerByNick(m2, 'user4')
  const m2Id = m2.room.selfId
  const vId = v.room.selfId
  const sign = (list) => signBans(idM1, list)
  const base = { v: 1, room: roomId, ts: Date.now(), bans: [{ ipk: victim.ident, nick: 'user4', ts: Date.now() }] }

  // (a) a list that names mallory as the owner
  const forgedA = { ...base, owner: idM1.id, seq: 50 }
  m1.room._sendRaw(m2Id, { ch: 'sys', t: 'bans', list: forgedA, sig: sign(forgedA) })
  // (b) a list that names the real owner but is signed with mallory's key
  const forgedB = { ...base, owner: ownerKey, seq: 51 }
  m1.room._sendRaw(m2Id, { ch: 'sys', t: 'bans', list: forgedB, sig: sign(forgedB) })
  // (c) the same forged list pushed straight at the victim as "you were removed"
  m1.room._sendRaw(vId, { ch: 'sys', t: 'removed', list: forgedB, sig: sign(forgedB) })
  // (d) a key-change notice: new words that mallory controls
  const evil = newInvite()
  const notice = { oldId: roomId, newId: resolveJoin({ invite: evil }).id, invite: evil, ts: Date.now(), owner: ownerKey }
  m1.room._sendRaw(m2Id, { ch: 'sys', t: 'rotate', ...notice, rsig: signRotate(idM1, notice) })
  await sleep(3500)

  assert.deepEqual(m2.room.bans, [], 'forged ban lists are ignored')
  assert.ok(sees(m2, 'user4'))
  assert.ok(v.room.joined, 'the victim is not removed by a forged notice')
  assert.ok(!v.events.some((e) => e.ev === 'removed'))
  assert.ok(!m2.events.some((e) => e.ev === 'rotate'), 'a key-change notice from a non-owner is ignored')

  // a real owner ban goes through
  await o.send({ cmd: 'peer-ban', id: peerByNick(o, 'user4').key })
  await v.waitFor((e) => e.ev === 'removed', 20000, 'real ban works')
  await until(() => m2.room.bans.length === 1 && m2.room.bans[0] === victim.ident, 20000, 'members adopt the real ban')
})

test('a saved ban list is applied on every connection even when the owner is not around', { timeout: 120000 }, async (t) => {
  const testnet = await startTestnet()
  const invite = newInvite()
  const roomId = resolveJoin({ invite }).id
  const idO = generateIdentity()
  const idV = generateIdentity()
  const p = makePeer(testnet, 'P')
  const v = makePeer(testnet, 'V', { identity: idV })
  t.after(() => destroyAll([p, v], testnet))
  const list = { v: 1, room: roomId, owner: idO.id, seq: 3, ts: Date.now(), bans: [{ ipk: idV.id, nick: 'user4', ts: Date.now() }] }
  const sig = signBans(idO, list)
  // what the app restores from the saved room: pinned owner key + signed list
  await p.send({ cmd: 'join', invite, nick: 'member', ownerKey: idO.id, bans: { list, sig }, saved: true })
  assert.deepEqual(p.room.bans, [idV.id])
  await v.send({ cmd: 'join', invite, nick: 'user4' })
  await v.waitFor((e) => e.ev === 'removed', 30000, 'refused by the restored ban list')
  assert.ok(!everSaw(p, 'user4'))

  // a saved list with a bad signature is not trusted
  const p2 = makePeer(testnet, 'P2')
  t.after(async () => { try { await p2.room.destroy() } catch {} })
  await p2.send({ cmd: 'join', invite: newInvite(), nick: 'member', ownerKey: idO.id, bans: { list: { ...list, room: 'deadbeef' }, sig }, saved: true })
  assert.deepEqual(p2.room.bans, [])
})

// ------------------------------------------------------------ key rotation
function manager (testnet, identity = generateIdentity()) {
  const events = []
  const mgr = createRoomManager({
    emit: (ev, d = {}) => events.push({ ev, ...d }),
    swarmOptions: { bootstrap: testnet.bootstrap },
    flushTimeout: 2000,
    testHooks: true,
    identity
  })
  return { mgr, events, identity }
}
const lastIn = (events, ev, room) => [...events].reverse().find((e) => e.ev === ev && (!room || e.room === room))
const seesIn = (events, room, nick) => !!lastIn(events, 'peers', room)?.peers.find((m) => m.nick === nick && m.online)

test('kick and rotate: members move to the new words automatically, the banned identity is left behind', { timeout: 180000 }, async (t) => {
  const testnet = await startTestnet()
  const O = manager(testnet)
  const M = manager(testnet)
  const V = manager(testnet)
  t.after(async () => { for (const x of [O, M, V]) await x.mgr.destroy(); await testnet.destroy() })

  await O.mgr.command({ cmd: 'create', nick: 'owner', name: 'Chess1632', max: 32, strength: 'standard' })
  const opened = O.events.find((e) => e.ev === 'room-opened')
  const oldId = opened.room
  const oldWords = opened.invite
  await M.mgr.command({ cmd: 'join', nick: 'user3', invite: oldWords })
  await V.mgr.command({ cmd: 'join', nick: 'user4', invite: oldWords })
  await until(() => seesIn(O.events, oldId, 'user3') && seesIn(O.events, oldId, 'user4'), 40000, 'owner sees both')

  // remove user4, then change the words
  await O.mgr.command({ cmd: 'peer-ban', room: oldId, id: lastIn(O.events, 'peers', oldId).peers.find((p) => p.nick === 'user4').key })
  await until(() => V.events.some((e) => e.ev === 'room-closed' && e.reason === 'removed'), 20000, 'user4 removed')
  await O.mgr.command({ cmd: 'rotate-words', room: oldId })

  // the member follows on its own
  await until(() => M.events.some((e) => e.ev === 'room-opened' && e.room !== oldId), 60000, 'member opened the new room')
  const mNew = M.events.find((e) => e.ev === 'room-opened' && e.room !== oldId)
  await until(() => O.events.some((e) => e.ev === 'room-opened' && e.room !== oldId), 30000, 'owner opened the new room')
  const oNew = O.events.find((e) => e.ev === 'room-opened' && e.room !== oldId)
  assert.equal(mNew.room, oNew.room, 'same new room')
  assert.notEqual(oNew.invite, oldWords, 'new words')
  assert.equal(oNew.iAmOwner, true)
  assert.equal(mNew.iAmOwner, false)
  assert.equal(mNew.name, 'Chess1632')
  assert.equal(mNew.ownerKey, O.identity.id)
  await until(() => M.events.some((e) => e.ev === 'room-closed' && e.room === oldId && e.reason === 'rotated'), 20000, 'old room left')
  await until(() => seesIn(M.events, mNew.room, 'owner') && seesIn(O.events, mNew.room, 'user3'), 60000, 'both in the new room')

  // the banned identity did not come along, and the ban carried over
  assert.ok(!V.events.some((e) => e.ev === 'room-opened' && e.room === mNew.room))
  assert.ok(!seesIn(O.events, mNew.room, 'user4') && !seesIn(M.events, mNew.room, 'user4'))
  assert.deepEqual(mNew.bans.list.bans.map((b) => b.ipk), [V.identity.id])
  assert.equal(mNew.bans.list.room, mNew.room, 'the ban list is re-signed for the new room')
})

test('wire envelope signatures: valid passes, tampering or wrong room/key fails', async () => {
  const { signWire, verifyWire } = await import('../lib/identity.mjs')
  const a = generateIdentity()
  const b = generateIdentity()
  const msg = { ch: 'chat', t: 'msg', from: 'app-a', nick: 'Ada', text: 'hello', ts: 1234, uid: 'u1' }
  const sig = signWire(a, 'room-1', msg)
  assert.equal(verifyWire(a.id, sig, 'room-1', { ...msg, wipk: a.id, wsig: sig }), true)
  assert.equal(verifyWire(b.id, sig, 'room-1', msg), false, 'wrong identity key')
  assert.equal(verifyWire(a.id, sig, 'room-2', msg), false, 'wrong room id')
  assert.equal(verifyWire(a.id, sig, 'room-1', { ...msg, text: 'tampered' }), false, 'tampered body')
  assert.equal(verifyWire(a.id, sig, 'room-1', { ...msg, from: 'app-b' }), false, 'tampered sender')
})
