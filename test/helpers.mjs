import createTestnet from 'hyperdht/testnet.js'
import { createRoom } from '../lib/room.mjs'
import { generateInvite, _setKdfParamsForTests } from '../lib/invite.mjs'

// real Argon2id parameters cost ~0.5 s and 256 MiB per derivation; tests use cheap ones
_setKdfParamsForTests({ ops: 1, mem: 8 * 1024 * 1024 })

export const newInvite = (strength) => generateInvite(strength).phrase

export async function startTestnet (size = 3) {
  return createTestnet(size)
}

// A room peer with an event log and a promise-based waiter.
export function makePeer (testnet, name, extra = {}) {
  const events = []
  const waiters = []
  const emit = (ev, data = {}) => {
    const e = { ev, ...data }
    events.push(e)
    for (const w of [...waiters]) {
      if (w.pred(e)) {
        waiters.splice(waiters.indexOf(w), 1)
        clearTimeout(w.timer)
        w.resolve(e)
      }
    }
  }
  const room = createRoom({
    emit,
    swarmOptions: { bootstrap: testnet.bootstrap },
    flushTimeout: 3000,
    testHooks: true,
    ...extra
  })
  const waitFor = (pred, ms = 15000, label = 'event') => {
    const hit = events.find(pred)
    if (hit) return Promise.resolve(hit)
    return new Promise((resolve, reject) => {
      const w = { pred, resolve }
      w.timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(w), 1)
        reject(new Error(`${name}: timed out waiting for ${label}`))
      }, ms)
      waiters.push(w)
    })
  }
  // only events emitted after now
  const waitForNext = (pred, ms, label) => {
    const start = events.length
    return waitFor((e) => events.indexOf(e) >= start && pred(e), ms, label)
  }
  return { name, room, events, waitFor, waitForNext, send: (cmd) => room.command(cmd) }
}

export async function joinedPair (testnet, invite = newInvite(), opts = {}) {
  const a = makePeer(testnet, 'Ada')
  const b = makePeer(testnet, 'Grace')
  await Promise.all([
    a.send({ cmd: 'join', invite, nick: 'Ada', owner: true, ...(opts.a || {}) }),
    b.send({ cmd: 'join', invite, nick: 'Grace', ...(opts.b || {}) })
  ])
  const sees = (p, id) => (e) => e.ev === 'peers' && e.peers.some((m) => m.id === id)
  await Promise.all([
    a.waitFor(sees(a, b.room.selfId), 20000, 'Grace in roster'),
    b.waitFor(sees(b, a.room.selfId), 20000, 'Ada in roster')
  ])
  return { a, b, invite }
}
