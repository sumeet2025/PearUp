import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestnet, makePeer, newInvite } from './helpers.mjs'
import { createRoomManager } from '../lib/room-manager.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('the creator names the room; joiners learn name and limit after the handshake', { timeout: 60000 }, async (t) => {
  const testnet = await startTestnet()
  const invite = newInvite()
  const a = makePeer(testnet, 'Ada')
  const b = makePeer(testnet, 'Grace')
  t.after(async () => { await a.room.destroy(); await b.room.destroy(); await testnet.destroy() })

  await a.send({ cmd: 'join', invite, nick: 'Ada', owner: true, name: '  Chess night  ', max: 4 })
  const opened = a.events.find((e) => e.ev === 'room-opened')
  assert.equal(opened.name, 'Chess night')
  assert.equal(opened.max, 4)
  assert.equal(opened.owner, true)
  assert.equal(opened.invite, invite)

  await b.send({ cmd: 'join', invite, nick: 'Grace' })
  const meta = await b.waitFor((e) => e.ev === 'room-meta' && e.name === 'Chess night', 20000, 'room meta at Grace')
  assert.equal(meta.max, 4)
  const st = [...b.events].reverse().find((e) => e.ev === 'status')
  assert.equal(st.name, 'Chess night')
  assert.equal(st.max, 4)
  assert.equal(st.owner, false)
})

test('member limit: existing members turn away a newcomer with "room full"', { timeout: 90000 }, async (t) => {
  const testnet = await startTestnet()
  const invite = newInvite()
  const a = makePeer(testnet, 'Ada')
  const b = makePeer(testnet, 'Grace')
  const c = makePeer(testnet, 'Linus')
  t.after(async () => { await a.room.destroy(); await b.room.destroy(); await c.room.destroy(); await testnet.destroy() })

  await a.send({ cmd: 'join', invite, nick: 'Ada', owner: true, name: 'Duel', max: 2 })
  await b.send({ cmd: 'join', invite, nick: 'Grace' })
  await b.waitFor((e) => e.ev === 'peers' && e.peers.length === 2, 20000, 'Grace sees Ada')
  await a.waitFor((e) => e.ev === 'peers' && e.peers.length === 2, 20000, 'Ada sees Grace')

  await c.send({ cmd: 'join', invite, nick: 'Linus' })
  const full = await c.waitFor((e) => e.ev === 'room-full', 30000, 'room full at Linus')
  assert.equal(full.max, 2)
  assert.equal(full.name, 'Duel')
  await c.waitFor((e) => e.ev === 'status' && e.joined === false, 10000, 'Linus left the room')

  // the room is unchanged for the two members
  await sleep(1000)
  const peersA = [...a.events].reverse().find((e) => e.ev === 'peers')
  assert.equal(peersA.peers.length, 2)
  assert.ok(!a.events.some((e) => e.ev === 'peers' && e.peers.some((p) => p.nick === 'Linus')))
  assert.ok(!c.events.some((e) => e.ev === 'chat'))
})

test('under the limit, newcomers are accepted; default limit is 8', { timeout: 60000 }, async (t) => {
  const testnet = await startTestnet()
  const invite = newInvite()
  const a = makePeer(testnet, 'Ada')
  const b = makePeer(testnet, 'Grace')
  t.after(async () => { await a.room.destroy(); await b.room.destroy(); await testnet.destroy() })
  await a.send({ cmd: 'join', invite, nick: 'Ada', owner: true, name: 'Open house' })
  assert.equal(a.events.find((e) => e.ev === 'room-opened').max, 8)
  await b.send({ cmd: 'join', invite, nick: 'Grace' })
  await b.waitFor((e) => e.ev === 'peers' && e.peers.length === 2, 20000, 'Grace sees Ada')
})

test('the manager keeps several rooms open at once and tags every event with its room', { timeout: 90000 }, async (t) => {
  const testnet = await startTestnet()
  const events = []
  const mgr = createRoomManager({
    emit: (ev, data) => events.push({ ev, ...data }),
    swarmOptions: { bootstrap: testnet.bootstrap },
    flushTimeout: 2000,
    testHooks: true
  })
  const other = makePeer(testnet, 'Grace')
  const other2 = makePeer(testnet, 'Linus')
  t.after(async () => { await mgr.destroy(); await other.room.destroy(); await other2.room.destroy(); await testnet.destroy() })

  const inv1 = newInvite()
  const inv2 = newInvite('high')
  await mgr.command({ cmd: 'join', invite: inv1, nick: 'Ada', name: 'One', owner: true })
  await mgr.command({ cmd: 'create', nick: 'Ada', name: 'Two', max: 3, strength: 'high' })
  const opened = events.filter((e) => e.ev === 'room-opened')
  assert.equal(opened.length, 2)
  const r1 = opened.find((e) => e.invite === inv1).room
  const r2 = opened.find((e) => e.name === 'Two')
  assert.equal(r2.invite.split(' ').length, 12) // high security
  assert.equal(r2.owner, true)
  assert.notEqual(r1, r2.room)
  assert.equal(mgr.size, 2)

  await other.send({ cmd: 'join', invite: inv1, nick: 'Grace' })
  await other2.send({ cmd: 'join', invite: r2.invite, nick: 'Linus' })
  await other.waitFor((e) => e.ev === 'peers' && e.peers.length === 2, 20000, 'Grace in room one')
  await other2.waitFor((e) => e.ev === 'peers' && e.peers.length === 2, 20000, 'Linus in room two')

  // chat in room one is only seen in room one
  await other.send({ cmd: 'chat', text: 'only room one' })
  await sleep(1500)
  const chats = events.filter((e) => e.ev === 'chat')
  assert.equal(chats.length, 1)
  assert.equal(chats[0].room, r1)

  // a command goes to the room it names
  await mgr.command({ cmd: 'chat', room: r2.room, text: 'only room two' })
  await other2.waitFor((e) => e.ev === 'chat' && e.text === 'only room two', 10000, 'chat in room two')
  assert.ok(!other.events.some((e) => e.text === 'only room two'))

  // leaving one room keeps the other connected
  await mgr.command({ cmd: 'leave', room: r1 })
  assert.ok(events.some((e) => e.ev === 'room-closed' && e.room === r1))
  assert.equal(mgr.size, 1)
  await mgr.command({ cmd: 'chat', room: r2.room, text: 'still here' })
  await other2.waitFor((e) => e.ev === 'chat' && e.text === 'still here', 10000, 'room two still alive')

  // bad input: reported, not thrown
  await mgr.command({ cmd: 'join', invite: 'one two three', nick: 'Ada' })
  assert.ok(events.some((e) => e.ev === 'join-error' && e.code === 'length'))
  await mgr.command({ cmd: 'join', room: 'guessable', nick: 'Ada' })
  assert.ok(events.some((e) => e.ev === 'join-error' && e.code === 'short-not-allowed'))
})

test('a turned-away newcomer is removed from the manager', { timeout: 90000 }, async (t) => {
  const testnet = await startTestnet()
  const invite = newInvite()
  const a = makePeer(testnet, 'Ada')
  const b = makePeer(testnet, 'Grace')
  const events = []
  const mgr = createRoomManager({ emit: (ev, d) => events.push({ ev, ...d }), swarmOptions: { bootstrap: testnet.bootstrap }, flushTimeout: 2000, testHooks: true })
  t.after(async () => { await mgr.destroy(); await a.room.destroy(); await b.room.destroy(); await testnet.destroy() })
  await a.send({ cmd: 'join', invite, nick: 'Ada', owner: true, name: 'Duel', max: 2 })
  await b.send({ cmd: 'join', invite, nick: 'Grace' })
  await b.waitFor((e) => e.ev === 'peers' && e.peers.length === 2, 20000, 'duel full')
  await mgr.command({ cmd: 'join', invite, nick: 'Linus' })
  const deadline = Date.now() + 30000
  while (!events.some((e) => e.ev === 'room-closed' && e.reason === 'full') && Date.now() < deadline) await sleep(100)
  assert.ok(events.some((e) => e.ev === 'room-full' && e.max === 2))
  assert.ok(events.some((e) => e.ev === 'room-closed' && e.reason === 'full'))
  assert.equal(mgr.size, 0)
})

test('room lifecycle commands (create, join, leave, rotate-words, upgrade-room) are serialized while non-lifecycle commands do not block', async () => {
  const { createRoomManager } = await import('../lib/room-manager.mjs')
  const { generateInvite } = await import('../lib/invite.mjs')
  const log = []
  let activeLifecycle = 0
  let maxLifecycle = 0
  const makeFakeRoom = () => {
    let joined = false
    return {
      get joined () { return joined },
      async command (cmd) {
        if (cmd.cmd === 'join' || cmd.cmd === 'rotate-words' || cmd.cmd === 'upgrade-room') {
          activeLifecycle++
          if (activeLifecycle > maxLifecycle) maxLifecycle = activeLifecycle
          log.push('start:' + cmd.cmd)
          await new Promise((r) => setTimeout(r, 40))
          if (cmd.cmd === 'join') joined = true
          log.push('end:' + cmd.cmd)
          activeLifecycle--
        } else {
          log.push('fast:' + cmd.cmd)
        }
      },
      async destroy () {
        activeLifecycle++
        if (activeLifecycle > maxLifecycle) maxLifecycle = activeLifecycle
        log.push('start:destroy')
        await new Promise((r) => setTimeout(r, 20))
        joined = false
        log.push('end:destroy')
        activeLifecycle--
      }
    }
  }
  const events = []
  const mgr = createRoomManager({ emit: (ev, d) => events.push({ ev, ...d }), createRoomImpl: makeFakeRoom })
  const phrase = generateInvite('standard').phrase

  // Fire overlapping join, rotate-words, leave, plus a non-lifecycle invite-check in the middle
  const pJoin = mgr.command({ cmd: 'join', invite: phrase, nick: 'Ada' })
  const pCheck = mgr.command({ cmd: 'invite-check', seq: 1, text: phrase })
  const pRotate = mgr.command({ cmd: 'rotate-words' })
  const pLeave = mgr.command({ cmd: 'leave' })

  await pCheck
  assert.ok(events.some((e) => e.ev === 'invite-check' && e.seq === 1), 'non-lifecycle invite-check did not wait for join')
  await Promise.all([pJoin, pRotate, pLeave])

  assert.equal(maxLifecycle, 1, 'lifecycle transitions never overlap')
  assert.deepEqual(log, ['start:join', 'end:join', 'start:rotate-words', 'end:rotate-words', 'start:destroy', 'end:destroy'])
  assert.equal(mgr.size, 0)
})
