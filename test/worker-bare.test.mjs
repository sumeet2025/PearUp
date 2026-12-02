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

  const readyA = await a.waitFor((e) => e.ev === 'worker-ready', 20000, 'A ready')
  const readyB = await b.waitFor((e) => e.ev === 'worker-ready', 20000, 'B ready')

  a.send({ cmd: 'join', room: 'Bare-E2E', nick: 'Ada' })
  b.send({ cmd: 'join', room: 'bare-e2e', nick: 'Grace' })

  await a.waitFor((e) => e.ev === 'peers' && e.peers.some((p) => p.id === readyB.selfId), 30000, 'A sees B')
  await b.waitFor((e) => e.ev === 'peers' && e.peers.some((p) => p.id === readyA.selfId), 30000, 'B sees A')

  a.send({ cmd: 'chat', text: 'hello over bare' })
  const msg = await b.waitFor((e) => e.ev === 'chat' && e.text === 'hello over bare', 15000, 'chat at B')
  assert.equal(msg.nick, 'Ada')

  // an invalid command must not kill the worker
  a.send({ cmd: 'join', room: '', nick: 'Ada' })
  await a.waitFor((e) => e.ev === 'toast' && /room code/i.test(e.text), 5000, 'error toast')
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
