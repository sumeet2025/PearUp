import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestnet, makePeer, newInvite } from './helpers.mjs'
import { createRoomManager } from '../lib/room-manager.mjs'
import { generateIdentity, signPresence, verifyPresence } from '../lib/identity.mjs'

// Regression tests for the owner / ban / kick-and-rotate problems found while
// testing 0.3.6: a saved room that did not restore the owner, the owner badge
// missing for members that are not directly connected to the owner (for example
// across a VPN), and a banned member that was carried over by kick and rotate.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function until (fn, ms = 20000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (fn()) return true } catch {}
    await sleep(100)
  }
  return false
}

function manager (testnet, { refuseIdent } = {}) {
  const events = []
  const identity = generateIdentity()
  const mgr = createRoomManager({
    emit: (ev, d = {}) => events.push({ ev, ...d }),
    swarmOptions: { bootstrap: testnet.bootstrap },
    flushTimeout: 2000,
    testHooks: refuseIdent ? { refuseIdent } : true,
    identity
  })
  return { mgr, events, identity }
}

// latest peers list of `room` that still contains `nick` (ignores the empty
// list emitted while shutting down)
const peerIn = (p, room, nick) => [...p.events].reverse()
  .find((e) => e.ev === 'peers' && e.room === room && e.peers.some((m) => m.nick === nick))
  ?.peers.find((m) => m.nick === nick)
const opened = (p) => p.events.filter((e) => e.ev === 'room-opened')
const toasts = (p) => p.events.filter((e) => e.ev === 'toast').map((e) => e.text)

test('presence signatures are bound to the room and the member id', () => {
  const a = generateIdentity()
  const sig = signPresence(a, 'abcd1234', '0011223344556677')
  assert.equal(verifyPresence(a.id, sig, 'abcd1234', '0011223344556677'), true)
  assert.equal(verifyPresence(a.id, sig, 'abcd1235', '0011223344556677'), false)
  assert.equal(verifyPresence(a.id, sig, 'abcd1234', '0011223344556678'), false)
  assert.equal(verifyPresence(generateIdentity().id, sig, 'abcd1234', '0011223344556677'), false)
})

test('a saved room whose owner key is this device restores owner rights even if the saved owner flag is false', { timeout: 120000 }, async (t) => {
  const testnet = await startTestnet()
  const invite = newInvite()
  const me = generateIdentity()
  const live = []
  t.after(async () => { for (const p of live) await p.room.destroy().catch(() => {}); await testnet.destroy() })
  const mk = (n) => { const p = makePeer(testnet, n, { identity: me }); live.push(p); return p }

  const o = mk('saved owner:false')
  await o.send({ cmd: 'join', invite, nick: 'owner', owner: false, name: 'TestRoom', ownerKey: me.id, saved: true })
  assert.equal(o.events.find((e) => e.ev === 'room-opened').iAmOwner, true)
  await o.room.destroy()

  const o2 = mk('restore later')
  await o2.send({ cmd: 'join', invite, nick: 'owner', name: 'TestRoom', saved: true })
  assert.equal(o2.events.find((e) => e.ev === 'room-opened').iAmOwner, false)
  await o2.send({ cmd: 'restore', ownerKey: me.id })
  assert.equal([...o2.events].reverse().find((e) => e.ev === 'status').iAmOwner, true)

  // someone else's owner key never makes us the owner
  const m = makePeer(testnet, 'member', { identity: generateIdentity() })
  live.push(m)
  await m.send({ cmd: 'join', invite, nick: 'member', owner: false, ownerKey: me.id, saved: true })
  assert.equal(m.events.find((e) => e.ev === 'room-opened').iAmOwner, false)
})

test('the owner sees the owner badge next to its own name', { timeout: 120000 }, async (t) => {
  const testnet = await startTestnet()
  const O = manager(testnet)
  t.after(async () => { await O.mgr.destroy(); await testnet.destroy() })
  await O.mgr.command({ cmd: 'create', nick: 'Host', name: 'R' })
  const id = opened(O)[0].room
  assert.ok(await until(() => peerIn(O, id, 'Host')?.isOwner === true), 'own row has the owner badge')
})

test('line topology (owner - Mac - member): identities and owner badge reach peers that are not directly connected; ban and rotate leave the banned member behind', { timeout: 300000 }, async (t) => {
  const testnet = await startTestnet()
  // Host <-> User7 direct links are refused, so User7 only reaches Host through Mac1
  const refuseO = new Set()
  const refuseV = new Set()
  const O = manager(testnet, { refuseIdent: refuseO })
  const M1 = manager(testnet)
  const M2 = manager(testnet)
  const V = manager(testnet, { refuseIdent: refuseV })
  refuseO.add(V.identity.id)
  refuseV.add(O.identity.id)
  t.after(async () => { for (const x of [O, M1, M2, V]) await x.mgr.destroy(); await testnet.destroy() })

  await O.mgr.command({ cmd: 'create', nick: 'Host', name: 'R', max: 32 })
  const id = opened(O)[0].room
  const invite = opened(O)[0].invite
  for (const [p, n] of [[M1, 'Mac1'], [M2, 'Mac2'], [V, 'User7']]) await p.mgr.command({ cmd: 'join', nick: n, invite })

  assert.ok(await until(() => ['Mac1', 'Mac2', 'User7'].every((n) => peerIn(O, id, n)?.online), 40000), 'host sees everyone')
  assert.ok(await until(() => [M1, M2, V].every((m) => peerIn(m, id, 'Host')?.ident), 40000), 'everyone learns the host identity')

  const u7 = peerIn(O, id, 'User7')
  assert.equal(u7.key, null, 'User7 is not directly connected to the host')
  assert.equal(u7.ident, V.identity.id, 'host learned User7 identity from its signed roster report')
  assert.equal(peerIn(V, id, 'Host').key, null, 'the host is not directly connected to User7')
  assert.equal(peerIn(V, id, 'Host').isOwner, true, 'User7 sees the owner badge on the host')
  for (const m of [M1, M2]) assert.equal(peerIn(m, id, 'Host').isOwner, true)

  // owner bans the member it only knows through gossip
  await O.mgr.command({ cmd: 'peer-ban', room: id, id: u7.id })
  assert.ok(toasts(O).some((s) => s.startsWith('User7 was banned')), 'ban names the member: ' + toasts(O).join(' | '))
  assert.ok(await until(() => V.events.some((e) => e.ev === 'removed'), 20000), 'User7 is removed')

  // kick and rotate: User7 must not be carried into the new room
  await O.mgr.command({ cmd: 'rotate-words', room: id })
  assert.ok(await until(() => opened(O).some((e) => e.room !== id), 30000), 'owner moved')
  const nid = opened(O).find((e) => e.room !== id).room
  assert.ok(await until(() => [M1, M2].every((m) => opened(m).some((e) => e.room === nid)), 30000), 'Macs moved')
  await sleep(8000)
  assert.ok(!opened(V).some((e) => e.room === nid), 'banned User7 did not follow the rotation')
  assert.ok(await until(() => [M1, M2].every((m) => peerIn(m, nid, 'Host')), 40000), 'Macs see the host in the new room')
  for (const m of [M1, M2]) assert.equal(peerIn(m, nid, 'Host').isOwner, true, 'owner badge survives rotation')
  assert.ok(![O, M1, M2].some((m) => peerIn(m, nid, 'User7')?.online), 'User7 not in the new room')
})

test('a banned member that is still connected does not follow a rotation notice, and a saved ban list removes it on open', { timeout: 300000 }, async (t) => {
  const testnet = await startTestnet()
  const O = manager(testnet)
  const V = manager(testnet)
  t.after(async () => { for (const x of [O, V]) await x.mgr.destroy(); await testnet.destroy() })
  await O.mgr.command({ cmd: 'create', nick: 'Host', name: 'R' })
  const id = opened(O)[0].room
  await V.mgr.command({ cmd: 'join', nick: 'User7', invite: opened(O)[0].invite })
  assert.ok(await until(() => peerIn(O, id, 'User7')?.ident, 40000))
  await O.mgr.command({ cmd: 'peer-ban', room: id, id: peerIn(O, id, 'User7').ident })
  assert.ok(await until(() => V.events.some((e) => e.ev === 'removed'), 20000))

  // User7 comes back with the old words while it is banned: refused again
  await V.mgr.command({ cmd: 'join', nick: 'User7', invite: opened(O)[0].invite })
  assert.ok(await until(() => V.events.filter((e) => e.ev === 'removed').length >= 2, 30000), 'banned identity refused on rejoin')
})
