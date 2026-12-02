// End-to-end through the real Bare worker (workers/main.mjs), spawned the same
// way electron/main.js does it (pear-runtime -> bare-sidecar), on a local DHT.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import PearRuntime from 'pear-runtime'
import createTestnet from 'hyperdht/testnet.js'
import { generateInvite } from '../lib/invite.mjs'

const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'workers', 'main.mjs')

function spawnWorker (bootstrap) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pearup-w-'))
  const w = PearRuntime.run(entry, [dir, bootstrap])
  const events = []
  const waiters = []
  let buf = ''
  let stderr = ''
  w.stderr.on('data', (d) => { stderr += d })
  w.on('data', (chunk) => {
    buf += chunk.toString()
    let i
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      const e = JSON.parse(line)
      events.push(e)
      for (const x of [...waiters]) if (x.pred(e)) { waiters.splice(waiters.indexOf(x), 1); clearTimeout(x.t); x.resolve(e) }
    }
  })
  const waitFor = (pred, ms = 20000, label = 'event') => {
    const hit = events.find(pred)
    if (hit) return Promise.resolve(hit)
    return new Promise((resolve, reject) => {
      const x = { pred, resolve }
      x.t = setTimeout(() => reject(new Error(`timeout: ${label}\nstderr: ${stderr}`)), ms)
      waiters.push(x)
    })
  }
  return { w, events, waitFor, send: (c) => w.write(JSON.stringify(c) + '\n'), stderr: () => stderr }
}

test('two Bare workers join a room and chat over a local DHT', { timeout: 90000 }, async (t) => {
  const testnet = await createTestnet(3)
  const bs = testnet.bootstrap.map((b) => `${b.host}:${b.port}`).join(',')
  const a = spawnWorker(bs)
  const b = spawnWorker(bs)
  t.after(async () => {
    try { a.w.destroy() } catch {}
    try { b.w.destroy() } catch {}
    await testnet.destroy()
  })

  await a.waitFor((e) => e.ev === 'worker-ready', 20000, 'A ready')
  await b.waitFor((e) => e.ev === 'worker-ready', 20000, 'B ready')

  // the app hands each worker its profile's device identity at start
  a.send({ cmd: 'set-identity', seed: '11'.repeat(32) })
  b.send({ cmd: 'set-identity', seed: '22'.repeat(32) })

  // real 6-word invite; the worker derives topic + secret with the real Argon2id
  const inv = generateInvite()
  a.send({ cmd: 'create', name: 'E2E room', max: 4, nick: 'Ada' })
  const opened = await a.waitFor((e) => e.ev === 'room-opened', 60000, 'A room-opened')
  assert.equal(opened.name, 'E2E room')
  assert.equal(opened.max, 4)
  assert.equal(opened.owner, true)
  assert.equal(opened.invite.split(' ').length, 6)
  assert.ok(inv.phrase) // generator also works outside Bare
  b.send({ cmd: 'join', invite: opened.invite.toUpperCase().replace(/ /g, '-'), nick: 'Grace' })
  const readyA = { selfId: (await a.waitFor((e) => e.ev === 'status' && e.joined && e.selfId, 30000, 'A status')).selfId }
  const readyB = { selfId: (await b.waitFor((e) => e.ev === 'status' && e.joined && e.selfId, 60000, 'B status')).selfId }

  await a.waitFor((e) => e.ev === 'peers' && e.peers.some((p) => p.id === readyB.selfId), 30000, 'A sees B')
  await b.waitFor((e) => e.ev === 'peers' && e.peers.some((p) => p.id === readyA.selfId), 30000, 'B sees A')

  a.send({ cmd: 'chat', text: 'hello over bare' })
  const msg = await b.waitFor((e) => e.ev === 'chat' && e.text === 'hello over bare', 15000, 'chat at B')
  assert.equal(msg.nick, 'Ada')
  assert.equal(msg.room, opened.id)
  // room name travelled to the joiner after the handshake
  await b.waitFor((e) => e.ev === 'room-meta' && e.name === 'E2E room' && e.max === 4, 15000, 'room meta at B')

  // an invalid command must not kill the worker
  a.send({ cmd: 'join', invite: 'abandon abandon abandon', nick: 'Ada' })
  await a.waitFor((e) => e.ev === 'join-error' && e.code === 'length', 5000, 'error event')
  a.send({ cmd: 'join', room: 'guessable', nick: 'Ada' })
  await a.waitFor((e) => e.ev === 'join-error' && e.code === 'short-not-allowed', 5000, 'short refused')
  a.send({ cmd: 'chat', text: 'still alive' })
  await b.waitFor((e) => e.ev === 'chat' && e.text === 'still alive', 15000, 'second chat')

  // chess.js runs inside Bare: challenge, accept, one move each way
  a.send({ cmd: 'chess-invite', to: readyB.selfId, color: 'w' })
  await b.waitFor((e) => e.ev === 'chess' && e.invite, 15000, 'chess invite')
  b.send({ cmd: 'chess-accept' })
  await a.waitFor((e) => e.ev === 'chess' && e.session && e.session.myTurn, 15000, 'chess start')
  a.send({ cmd: 'chess-move', move: { from: 'e2', to: 'e4' } })
  await b.waitFor((e) => e.ev === 'chess' && e.session && e.session.ply === 1 && e.session.myTurn, 15000, 'move at B')
  b.send({ cmd: 'chess-move', move: { from: 'c7', to: 'c5' } })
  const done = await a.waitFor((e) => e.ev === 'chess' && e.session && e.session.ply === 2, 15000, 'reply at A')
  assert.deepEqual(done.session.history, ['e4', 'c5'])
})
