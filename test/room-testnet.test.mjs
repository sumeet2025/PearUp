import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestnet, joinedPair } from './helpers.mjs'

test('two peers discover each other on a local DHT and exchange chat', { timeout: 60000 }, async (t) => {
  const testnet = await startTestnet()
  const { a, b } = await joinedPair(testnet)
  t.after(async () => {
    await a.room.destroy()
    await b.room.destroy()
    await testnet.destroy()
  })

  const gotB = b.waitFor((e) => e.ev === 'chat' && e.text === 'hello from Ada', 10000, 'chat at Grace')
  await a.send({ cmd: 'chat', text: 'hello from Ada' })
  const msgB = await gotB
  assert.equal(msgB.nick, 'Ada')
  assert.equal(msgB.self, false)

  const gotA = a.waitFor((e) => e.ev === 'chat' && e.text === 'hi Ada' && !e.self, 10000, 'chat at Ada')
  await b.send({ cmd: 'chat', text: 'hi Ada' })
  assert.equal((await gotA).nick, 'Grace')

  const statusA = [...a.events].reverse().find((e) => e.ev === 'status')
  assert.equal(statusA.joined, true)
  assert.equal(statusA.peerCount, 1)
})

test('peers in different rooms do not see each other', { timeout: 60000 }, async (t) => {
  const testnet = await startTestnet()
  const { makePeer } = await import('./helpers.mjs')
  const a = makePeer(testnet, 'Ada')
  const b = makePeer(testnet, 'Grace')
  t.after(async () => {
    await a.room.destroy()
    await b.room.destroy()
    await testnet.destroy()
  })
  await Promise.all([
    a.send({ cmd: 'join', room: 'room-one', allowShort: true, nick: 'Ada' }),
    b.send({ cmd: 'join', room: 'room-two', allowShort: true, nick: 'Grace' })
  ])
  await new Promise((r) => setTimeout(r, 3000))
  const lastPeers = [...a.events].reverse().find((e) => e.ev === 'peers')
  assert.equal(lastPeers.peers.length, 1)
})
