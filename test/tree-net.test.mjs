import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestnet } from './helpers.mjs'
import { createRoomManager } from '../lib/room-manager.mjs'
import { generateIdentity } from '../lib/identity.mjs'

// Invite-tree rooms over a local DHT: personal invites, the gate hand-over,
// pruning with a silent key change, catch-up and the legacy upgrade.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until (fn, ms = 25000, label = 'condition') {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (fn()) return true } catch {}
    await sleep(100)
  }
  throw new Error('timed out: ' + label)
}

function manager (testnet, name, { refuseIdent, identity } = {}) {
  const events = []
  identity = identity || generateIdentity()
  const mgr = createRoomManager({
    emit: (ev, d = {}) => events.push({ ev, ...d }),
    swarmOptions: { bootstrap: testnet.bootstrap },
    flushTimeout: 2000,
    testHooks: refuseIdent ? { refuseIdent } : true,
    identity
  })
  const last = (ev, pred = () => true) => [...events].reverse().find((e) => e.ev === ev && pred(e))
  const p = { name, mgr, events, identity, ipk: identity.id, last }
  p.send = (cmd) => mgr.command(cmd)
  p.treeRoom = () => last('room-opened', (e) => e.kind === 'tree')?.id
  p.view = () => last('tree', (e) => e.room === p.treeRoom())?.view
  p.peers = () => last('peers', (e) => e.room === p.treeRoom() && e.peers.length)?.peers || []
  p.sees = (other) => p.peers().some((m) => m.ident === other.ipk && m.online)
  p.chat = () => events.filter((e) => e.ev === 'chat' && e.room === p.treeRoom()).map((e) => e.text)
  p.invite = async (mode) => {
    const before = events.filter((e) => e.ev === 'invite-created').length
    await p.send({ cmd: 'invite-create', room: p.treeRoom(), mode })
    await until(() => events.filter((e) => e.ev === 'invite-created').length > before, 15000, name + ' invite')
    return last('invite-created')
  }
  return p
}

async function world (t, n) {
  const testnet = await startTestnet()
  const ps = []
  t.after(async () => { for (const p of ps) await p.mgr.destroy().catch(() => {}); await testnet.destroy() })
  const mk = (name, o) => { const p = manager(testnet, name, o); ps.push(p); return p }
  return { testnet, mk }
}

async function joinWith (p, inv, useLink = false) {
  await p.send({ cmd: 'join', nick: p.name, invite: useLink ? inv.link : inv.phrase })
  await until(() => p.treeRoom(), 30000, p.name + ' admitted')
  return p.treeRoom()
}

test('personal invites: owner -> A -> B, single use, tree replicated, chat works', { timeout: 180000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Tree room' })
  await until(() => O.treeRoom() && O.last('invite-created'), 20000, 'owner room + first invite')
  const room = O.treeRoom()
  const inv1 = O.last('invite-created')
  assert.equal(inv1.words.length, 6)
  assert.match(inv1.link, /^pearup:\/\/join\/[a-z-]+\?t=/)

  const A = mk('A')
  assert.equal(await joinWith(A, inv1, true), room)
  // the lobby room was closed, not left in the list
  assert.ok(A.events.some((e) => e.ev === 'room-closed' && e.reason === 'admitted'))
  await until(() => A.sees(O) && O.sees(A), 25000, 'A and owner see each other')

  // single use: a second device with the same words is refused
  const X = mk('X')
  await X.send({ cmd: 'join', nick: 'X', invite: inv1.phrase })
  await sleep(500)
  assert.equal(X.treeRoom(), undefined)

  // A invites B (12 words); B ends up under A
  const inv2 = await A.invite('high')
  assert.equal(inv2.words.length, 12)
  const B = mk('B')
  await joinWith(B, inv2)
  await until(() => O.view()?.nodes.some((n) => n.ipk === B.ipk && n.parent === A.ipk), 25000, 'owner sees B under A')
  await until(() => B.view()?.recordCount >= 5 && B.view()?.invitedBy?.ipk === A.ipk, 25000, 'B has the tree and is under A')
  assert.equal(B.view().nodes.length, 1, 'B only sees their own branch')
  assert.ok(!B.view().nodes.some((n) => n.ipk === O.ipk))
  await until(() => B.sees(O) || B.sees(A), 25000, 'B connected')

  await O.send({ cmd: 'chat', room, text: 'hello tree' })
  await until(() => B.chat().includes('hello tree'), 20000, 'chat reaches B')
  assert.ok(X.events.some((e) => e.ev === 'join-error' || e.ev === 'room-opened'))
})

test('prune a branch: the pruned members are removed and stay out; the rest move to a new key', { timeout: 240000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'R' })
  await until(() => O.last('invite-created'), 20000)
  const room = O.treeRoom()
  const A = mk('A'); await joinWith(A, O.last('invite-created'))
  const D = mk('D'); await joinWith(D, await O.invite())
  const B = mk('B'); await joinWith(B, await A.invite())
  const C = mk('C'); await joinWith(C, await B.invite())
  const spare = await C.invite() // an open invite by someone about to be pruned
  await until(() => [A, B, C, D].every((p) => O.view()?.nodes.some((n) => n.ipk === p.ipk)), 25000, 'owner has the full tree')
  await until(() => D.view()?.recordCount >= 8, 25000, 'D has the records')
  assert.equal(D.view().nodes.length, 1, 'D only sees themselves')
  const epoch0 = O.last('status', (e) => e.room === room && e.epoch)?.epoch

  // A (an inviter) can't prune upward or sideways
  await A.send({ cmd: 'tree-prune', room, target: D.ipk, branch: true })
  assert.ok(A.events.some((e) => e.ev === 'toast' && /not allowed/.test(e.text)))

  // the owner prunes B's branch as spam
  await O.send({ cmd: 'tree-prune', room, target: B.ipk, branch: true, spam: true })
  await until(() => B.events.some((e) => e.ev === 'removed') && C.events.some((e) => e.ev === 'removed'), 25000, 'B and C removed')
  await until(() => D.last('status', (e) => e.room === room && e.epoch > epoch0) && A.last('status', (e) => e.room === room && e.epoch > epoch0), 25000, 'A and D moved to the new key')
  const v = O.view()
  assert.equal(v.nodes.find((n) => n.ipk === C.ipk).banned, true)
  assert.equal(v.nodes.find((n) => n.ipk === B.ipk).counts.confirmed, true)
  assert.equal(v.nodes.find((n) => n.ipk === A.ipk).counts.spammersInvited, 1)

  // the members who stay still talk
  await D.send({ cmd: 'chat', room, text: 'still here' })
  await until(() => A.chat().includes('still here'), 20000, 'chat after the prune')

  // C's open invite died with the prune
  const Y = mk('Y')
  await Y.send({ cmd: 'join', nick: 'Y', invite: spare.phrase })
  await sleep(500)
  assert.equal(Y.treeRoom(), undefined)
  // the owner undoes the prune: the tree shows it
  const pruneId = v.prunes[0].id
  await O.send({ cmd: 'tree-unprune', room, prune: pruneId })
  await until(() => !O.view().nodes.find((n) => n.ipk === B.ipk).banned, 10000, 'undo')
})

test('line topology: a member reached only through another member gets the tree, and is kept out of a rotation when pruned', { timeout: 240000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Line' })
  await until(() => O.last('invite-created'), 20000)
  const room = O.treeRoom()
  const M = mk('Middle'); await joinWith(M, O.last('invite-created'))
  const inv = await M.invite()
  // E can't connect straight to the owner (like the VPN case in 0.3.7)
  const E = mk('Edge', { refuseIdent: new Set([O.ipk]) })
  O.mgr // refuse in both directions
  await joinWith(E, inv)
  await until(() => O.view()?.nodes.some((n) => n.ipk === E.ipk), 25000, 'owner learns E through M')
  await until(() => E.view()?.recordCount >= 5 && E.view()?.invitedBy?.ipk === M.ipk, 25000, 'E has the records and is under Middle')
  assert.ok(!E.view().nodes.some((n) => n.ipk === O.ipk), 'E does not see the owner in the tree')
  await O.send({ cmd: 'tree-prune', room, target: E.ipk, branch: false, spam: true })
  await until(() => E.events.some((e) => e.ev === 'removed'), 25000, 'E removed through M')
  await until(() => M.last('status', (e) => e.room === room && e.epoch === 2), 25000, 'M on the new key')
  assert.ok(!E.events.some((e) => e.ev === 'status' && e.room === room && e.epoch === 2), 'E never got the new key')
})

test('a member who was away when the key changed catches up from anyone on the old key', { timeout: 240000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Away' })
  await until(() => O.last('invite-created'), 20000)
  const room = O.treeRoom()
  const A = mk('A'); await joinWith(A, O.last('invite-created'))
  await until(() => A.sees(O), 25000)
  await until(() => A.last('tree-save'), 10000)
  const saved = A.last('tree-save').tree
  await A.mgr.destroy()
  await O.send({ cmd: 'rekey', room })
  await until(() => O.last('status', (e) => e.room === room && e.epoch === 2), 10000)
  // A comes back with its saved (old) key
  const A2 = mk('A again', { identity: A.identity })
  await A2.send({ cmd: 'join', nick: 'A', tree: saved })
  await until(() => A2.last('status', (e) => e.room === room && e.epoch === 2), 30000, 'A caught up to the new key')
  await until(() => A2.sees(O), 25000, 'A back with the owner')
})

test('legacy upgrade: a shared-words room moves to personal invites, members keep their place', { timeout: 240000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', nick: 'Owner', name: 'Old' })
  const words = O.last('room-opened').invite
  const legacyId = O.last('room-opened').id
  const A = mk('A')
  await A.send({ cmd: 'join', nick: 'A', invite: words })
  await until(() => O.last('peers', (e) => e.room === legacyId && e.peers.some((m) => m.ident === A.ipk)), 25000, 'A in the legacy room')
  await until(() => A.last('room-state', (e) => e.room === legacyId && e.ownerKey === O.ipk), 25000, 'A knows the owner')
  await O.send({ cmd: 'upgrade-room', room: legacyId })
  await until(() => O.treeRoom() && A.treeRoom(), 30000, 'both moved')
  assert.equal(O.treeRoom(), A.treeRoom())
  assert.ok(A.events.some((e) => e.ev === 'room-closed' && e.reason === 'upgraded'))
  await until(() => A.view()?.nodes.some((n) => n.ipk === A.ipk && n.parent === O.ipk && n.via === 'legacy'), 20000, 'A adopted under the owner')
  await until(() => A.sees(O), 25000)
})

test('spam reports reach the inviter chain and admins; confirmed spammers cost the inviter points and invite rights', { timeout: 240000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Spam' })
  await until(() => O.last('invite-created'), 20000)
  const room = O.treeRoom()
  const Adm = mk('Adm'); await joinWith(Adm, O.last('invite-created'))
  await O.send({ cmd: 'tree-role', room, target: Adm.ipk, role: 'admin' })
  const A = mk('A'); await joinWith(A, await O.invite())
  const R = mk('Reporter'); await joinWith(R, await O.invite())
  const S1 = mk('S1'); await joinWith(S1, await A.invite())
  const S2 = mk('S2'); await joinWith(S2, await A.invite())
  await until(() => R.view()?.recordCount >= 10, 25000, 'reporter has the records')

  // a member reports S1; the inviter (A) and the admin get an alert, S2 does not
  await R.send({ cmd: 'tree-report', room, target: S1.ipk, reason: 'spam', text: 'buy coins' })
  await until(() => A.view()?.alerts.length === 1 && Adm.view()?.alerts.length === 1, 25000, 'alerts for inviter and admin')
  assert.equal(S2.view().alerts.length, 0)
  assert.equal(Adm.view().nodes.find((n) => n.ipk === S1.ipk).counts.reports, 1)
  assert.equal(A.view().nodes.find((n) => n.ipk === S1.ipk).counts, null, 'counters are for the owner and admins')

  assert.equal(R.view().points, 95, 'the report staked 5 points')
  // the admin removes both for spam (which also says "spam" on the report: the reporter gets 10 back)
  // and A drops to 40 points, under the 50 needed to invite, on every device
  await Adm.send({ cmd: 'tree-prune', room, target: S1.ipk, branch: false, spam: true })
  await until(() => Adm.view().nodes.find((n) => n.ipk === S1.ipk).banned, 10000)
  await until(() => R.view()?.points === 105, 25000, 'the reporter got the stake back plus 5')
  await Adm.send({ cmd: 'tree-prune', room, target: S2.ipk, branch: false, spam: true })
  await until(() => O.view()?.nodes.find((n) => n.ipk === A.ipk && !n.canInvite), 25000, 'A lost invite rights')
  assert.equal(O.view().nodes.find((n) => n.ipk === A.ipk).points, 40)
  await until(() => A.view()?.points === 40, 25000, 'A sees their own points')
  assert.ok(O.view().auto.some((a) => a.kind === 'invite' && a.target === A.ipk))
  assert.ok(!R.view().nodes.some((n) => n.ipk === A.ipk), 'a sibling does not see A in the tree')
  await A.send({ cmd: 'invite-create', room })
  assert.ok(A.events.some((e) => e.ev === 'toast' && /can't create invites/.test(e.text)))
  // the owner undoes it
  await O.send({ cmd: 'tree-override', room, target: A.ipk, what: 'invite' })
  await until(() => A.view()?.canInvite, 25000, 'A can invite again')
})

test('wrong-guess limit: a device that keeps failing the invite proof makes the gate stop answering for a while', { timeout: 120000 }, async (t) => {
  const { default: Hyperswarm } = await import('hyperswarm')
  const { deriveInviteKeys } = await import('../lib/invite.mjs')
  const { makeProof } = await import('../lib/auth.mjs')
  const b4a = (await import('b4a')).default
  const { testnet, mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Guess' })
  await until(() => O.last('invite-created'), 20000)
  const topic = deriveInviteKeys(O.last('invite-created').phrase).topic
  const swarms = []
  t.after(async () => { for (const s of swarms) await s.destroy().catch(() => {}) })
  for (let i = 0; i < 11; i++) {
    const s = new Hyperswarm({ bootstrap: testnet.bootstrap })
    swarms.push(s)
    s.on('connection', (socket) => {
      socket.on('error', () => {})
      socket.write(JSON.stringify({ ch: 'auth', t: 'proof', proof: makeProof(b4a.alloc(32, i + 1), socket.handshakeHash, socket.publicKey) }) + '\n')
    })
    s.join(topic, { client: true, server: false })
  }
  await until(() => O.events.some((e) => e.ev === 'security' && e.kind === 'invite-guess-lock'), 60000, 'gate locked')
  // while locked, the right words don't get an answer from this device either
  const B = mk('B')
  await B.send({ cmd: 'join', invite: O.last('invite-created').phrase, nick: 'B' })
  await new Promise((r) => setTimeout(r, 6000))
  assert.ok(!B.events.some((e) => e.ev === 'room-opened' && e.kind === 'tree'), 'gate is closed while locked')
})

test('a joiner is attributed to the member who made the invite, not the member who let them in', { timeout: 240000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Attribution' })
  await until(() => O.last('invite-created'), 20000)
  const room = O.treeRoom()
  const A = mk('A'); await joinWith(A, O.last('invite-created'))
  const ownerInv = await O.invite() // made by the owner...
  await sleep(3000) // the note is passed on to A
  // ...and the owner goes offline, so A is the only gate for it
  await O.send({ cmd: 'leave', room })
  const U = mk('U')
  await joinWith(U, ownerInv)
  await until(() => U.view()?.invitedBy?.ipk === O.ipk && U.view()?.recordCount >= 4, 25000, 'U is under the owner')
  assert.equal(U.view().nodes.find((n) => n.ipk === U.ipk).parent, O.ipk, 'U is under the owner, not under A (who admitted them)')
  assert.ok(!A.view().nodes.some((n) => n.ipk === U.ipk), 'A does not see a person the owner invited')
})

test('an inviter says "not spam"; the reporter appeals to the owner, who overturns it', { timeout: 240000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Judge' })
  await until(() => O.last('invite-created'), 20000)
  const room = O.treeRoom()
  const A = mk('A'); await joinWith(A, O.last('invite-created'))
  const R = mk('Reporter'); await joinWith(R, await O.invite())
  const S = mk('S'); await joinWith(S, await A.invite())
  await until(() => A.view()?.nodes.some((n) => n.ipk === S.ipk) && R.view()?.recordCount >= 6, 25000, 'A sees S and records have arrived')
  await R.send({ cmd: 'tree-report', room, target: S.ipk, reason: 'spam', text: 'buy coins' })
  await until(() => A.view()?.reports.length === 1, 25000, 'A sees the report')
  const rid = A.view().reports[0].id
  assert.equal(A.view().reports[0].canRule, true)
  assert.equal(R.view().reports[0].canRule, false)
  assert.equal(A.view().nodes.find((n) => n.ipk === S.ipk).canAct, true)

  await A.send({ cmd: 'tree-verdict', room, report: rid, vd: 'dismiss' })
  await until(() => R.view()?.reports[0]?.canAppeal, 25000, 'the reporter can appeal')
  assert.equal(R.view().points, 95)
  assert.equal(R.view().reports[0].appealCost, 10)
  assert.ok(R.view().alerts.includes(rid))
  assert.equal(O.view().nodes.find((n) => n.ipk === A.ipk).counts.dismissals, 1)

  await R.send({ cmd: 'tree-appeal', room, report: rid })
  await until(() => O.view()?.reports[0]?.lvl === 1 && O.view().reports[0].status === 'open', 25000, 'the appeal reached the owner')
  assert.ok(O.view().alerts.includes(rid))
  await O.send({ cmd: 'tree-verdict', room, report: rid, vd: 'confirm', remove: true })
  await until(() => R.view()?.points === 105, 25000, 'the reporter gets 5 + 10 back plus 5')
  await until(() => O.view()?.nodes.find((n) => n.ipk === S.ipk)?.banned, 25000, 'S removed')
  // A was overturned (-15) and invited a confirmed spammer (-30)
  await until(() => A.view()?.points === 55, 25000, 'A lost 45 points')
  assert.equal(A.view().reports[0].final, true)
})

test('a member who redeems another invite is let back in and the tree stays as it was', { timeout: 240000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Again' })
  await until(() => O.last('invite-created'), 20000)
  const A = mk('A'); await joinWith(A, O.last('invite-created'))
  await until(() => O.view()?.nodes.length === 2, 25000)
  const second = await O.invite()
  // same device (identity), fresh app: A uses the owner's second invite
  const A2 = mk('A2', { identity: A.identity })
  await joinWith(A2, second)
  const said = (p) => p.events.some((e) => e.ev === 'toast' && /already in this room/.test(e.text))
  await until(() => said(O) || said(A), 10000, 'the gate (any member can be one) says so')
  await until(() => said(A2), 10000, 'and so does the joiner')
  const v = O.view()
  assert.equal(v.nodes.length, 2)
  assert.equal(v.nodes.find((n) => n.ipk === A.ipk).parent, O.ipk)
  assert.equal(v.invites.find((i) => i.id === second.id).status, 'open', 'the second invite was not used up')
})

test('a personal-invite link does not open a new empty room when no one accepts it', { timeout: 120000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Orphan' })
  await until(() => O.last('invite-created'), 20000)
  const inv = O.last('invite-created')
  await O.send({ cmd: 'leave', room: O.treeRoom() })
  const X = mk('X')
  await X.send({ cmd: 'join', nick: 'X', invite: inv.link })
  await until(() => X.events.some((e) => e.ev === 'join-error'), 30000, 'joiner is told the invite was not accepted')
  assert.ok(!X.events.some((e) => e.ev === 'room-opened'), 'did not open a different room from the words')
})

test('a report is announced only to the people who judge it; the reporter alone gets the confirmation, nobody else learns who reported', { timeout: 240000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Quiet' })
  await until(() => O.last('invite-created'), 20000)
  const room = O.treeRoom()
  const A = mk('A'); await joinWith(A, O.last('invite-created'))
  const R = mk('Reporter'); await joinWith(R, await O.invite())
  const Other = mk('Other'); await joinWith(Other, await O.invite())
  const S = mk('S'); await joinWith(S, await A.invite())
  await until(() => [A, R, Other, S].every((p) => p.view()?.recordCount === O.view()?.recordCount) && O.view().recordCount >= 8, 40000, 'everyone has the records')

  const toastsOf = (p) => p.events.filter((e) => e.ev === 'toast').map((e) => e.text)
  const before = new Map([O, A, R, Other, S].map((p) => [p, toastsOf(p).length]))
  await R.send({ cmd: 'tree-report', room, target: S.ipk, reason: 'spam', text: 'buy coins' })
  await until(() => A.view()?.alerts.length === 1 && O.view()?.alerts.length === 1, 30000, 'judges alerted')
  await sleep(1500) // let it reach everyone

  const fresh = (p) => toastsOf(p).slice(before.get(p))
  assert.ok(fresh(R).some((x) => /^Reported as spam/.test(x)), 'the reporter gets the confirmation')
  for (const p of [O, A, R, Other, S]) {
    const n = fresh(p).filter((x) => /Reported as spam/.test(x)).length
    assert.equal(n, p === R ? 1 : 0, p.name + ' toasts: ' + fresh(p).join(' | '))
  }
  // judges get a badge (alerts in the tree view), not a toast; nobody else hears anything
  for (const p of [O, A, Other, S]) {
    assert.deepEqual(fresh(p).filter((x) => /report|spam|🚩|is here|are here|is back|lost connection| left$/i.test(x)), [], p.name + ' toasts: ' + fresh(p).join(' | '))
  }
  assert.equal(O.view().alerts.length, 1)
  assert.equal(A.view().alerts.length, 1)
  // Other is at A's depth outside A's branch, so they may vote on it
  assert.equal(Other.view().alerts.length, 1)
  assert.equal(Other.view().reports[0].canVote, true)
  assert.equal(S.view().alerts.length, 0)
  // the reported person's views never held the reporter or the report
  for (const p of [S]) {
    const views = p.events.filter((e) => e.ev === 'tree' && e.room === p.treeRoom()).map((e) => e.view)
    assert.ok(views.length > 0)
    for (const v of views) {
      assert.equal(v.reports.length, 0)
      assert.equal(v.alerts.length, 0)
      assert.ok(!v.log.some((e) => e.t === 'report'))
      assert.ok(!JSON.stringify({ ...v, ownerInvited: [] }).includes(R.ipk), p.name + ' never sees the reporter in the tree view (the open list of who the owner invited aside)')
    }
  }
  // the judges can read it, including the reporter's name
  assert.equal(O.view().reports[0].by, R.ipk)
  assert.equal(A.view().reports[0].by, R.ipk)
  assert.equal(A.view().names[R.ipk], 'Reporter')
  assert.ok(!A.view().nodes.some((n) => n.ipk === R.ipk), 'the inviter still only sees their own branch')
})

test('creating an invite or filing a report does not retrigger presence or reconnect anyone', { timeout: 240000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Busy' })
  await until(() => O.last('invite-created'), 20000)
  const room = O.treeRoom()
  const ps = []
  for (let i = 1; i <= 3; i++) { const p = mk('P' + i); await joinWith(p, i === 1 ? O.last('invite-created') : await O.invite()); ps.push(p) }
  await until(() => ps.every((p) => p.sees(O)) && [O, ...ps].every((a) => ps.every((b) => a === b || a.sees(b))), 40000, 'everyone sees everyone')
  const all = [O, ...ps]

  const presenceRe = /\b(is|are) here\b|\bis back\b|lost connection|\bleft\b/
  const presence = (p, from) => p.events.slice(from).filter((e) => e.ev === 'toast' && presenceRe.test(e.text)).map((e) => e.text)
  const onlineOf = (p) => (p.last('peers', (e) => e.room === p.treeRoom())?.peers || []).filter((m) => m.online !== false).map((m) => m.id).sort()
  const snap = () => new Map(all.map((p) => [p, { ev: p.events.length, online: onlineOf(p), recs: p.view()?.recordCount || 0 }]))
  const assertStable = (label, before) => {
    for (const p of all) {
      assert.deepEqual(presence(p, before.get(p).ev), [], p.name + ' presence after ' + label + ': ' + presence(p, before.get(p).ev).join(' | '))
      assert.deepEqual(onlineOf(p), before.get(p).online, p.name + ' online set changed after ' + label)
      for (const e of p.events.slice(before.get(p).ev).filter((x) => x.ev === 'peers' && x.room === p.treeRoom())) {
        const nowOn = e.peers.filter((m) => m.online !== false).map((m) => m.id).sort()
        assert.deepEqual(nowOn, before.get(p).online, p.name + ' roster changed after ' + label)
      }
    }
  }

  // joining a busy room also must not toast "X is here" on the people already there
  const beforeJoin = snap()
  const N = mk('Newcomer')
  await joinWith(N, await O.invite())
  await until(() => all.every((p) => N.sees(p) && p.sees(N)), 60000, 'newcomer is in')
  await sleep(1500)
  for (const p of all) {
    assert.deepEqual(presence(p, beforeJoin.get(p).ev), [], p.name + ' presence when someone joins: ' + presence(p, beforeJoin.get(p).ev).join(' | '))
  }
  assert.deepEqual(N.events.filter((e) => e.ev === 'toast' && presenceRe.test(e.text)).map((e) => e.text), [], 'newcomer presence: ' + presence(N, 0).join(' | '))
  all.push(N)

  const beforeInv = snap()
  await O.send({ cmd: 'invite-create', room, mode: 'standard' })
  await until(() => all.every((p) => (p.view()?.recordCount || 0) > beforeInv.get(p).recs), 25000, 'invite record reached everyone')
  await sleep(1500)
  assertStable('invite', beforeInv)

  const beforeRep = snap()
  await ps[0].send({ cmd: 'tree-report', room, target: ps[1].ipk, reason: 'spam', text: 'buy coins' })
  await until(() => O.view()?.alerts.length >= 1, 30000, 'owner sees the report')
  await sleep(1500)
  assertStable('report', beforeRep)
  for (const p of all) {
    if (p === ps[0]) continue
    const spamToasts = p.events.slice(beforeRep.get(p).ev).filter((e) => e.ev === 'toast' && /report|spam|🚩/i.test(e.text)).map((e) => e.text)
    assert.deepEqual(spamToasts, [], p.name + ' report toast: ' + spamToasts.join(' | '))
  }
  assert.ok(ps[0].events.slice(beforeRep.get(ps[0]).ev).some((e) => e.ev === 'toast' && /^Reported as spam/.test(e.text)), 'the reporter still gets the confirmation')
})

test('a used personal invite, typed as words or as a link without its ?t= part, fails and opens no room', { timeout: 240000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'BestRoom1' })
  await until(() => O.last('invite-created'), 20000)
  const room = O.treeRoom()
  const inv = O.last('invite-created')
  const A = mk('User5')
  assert.equal(await joinWith(A, inv), room, 'the first person with the words gets in')
  await until(() => A.sees(O), 25000)

  const opened = (p) => p.events.filter((e) => e.ev === 'room-opened')
  const failed = (p) => p.events.filter((e) => e.ev === 'join-error')
  const MSG = "This invite was already used, has expired, or isn't valid. Ask for a new one."

  // words only, typed into the join field (the invite is used up, members are online)
  const X = mk('User6')
  await X.send({ cmd: 'join', nick: 'User6', invite: inv.phrase })
  await until(() => failed(X).length > 0, 45000, 'words of a used invite are refused')
  assert.equal(failed(X)[0].error, MSG)
  assert.equal(opened(X).length, 0, 'no new room from used words')

  // a link whose ?t= part was deleted
  const stripped = inv.link.replace(/\?.*$/, '')
  assert.ok(!stripped.includes('?'))
  const Y = mk('User7')
  await Y.send({ cmd: 'join', nick: 'User7', invite: stripped })
  await until(() => failed(Y).length > 0, 45000, 'stripped link is refused')
  assert.equal(failed(Y)[0].error, MSG)
  assert.equal(opened(Y).length, 0, 'no new room from a stripped link')

  // the full link of a used invite
  const Z = mk('User8')
  await Z.send({ cmd: 'join', nick: 'User8', invite: inv.link })
  await until(() => failed(Z).length > 0, 45000, 'full link of a used invite is refused')
  assert.equal(opened(Z).length, 0)

  // two people with the same (used) words at the same time must not find each other
  const P = mk('P'); const Q = mk('Q')
  await Promise.all([
    P.send({ cmd: 'join', nick: 'P', invite: inv.phrase }),
    Q.send({ cmd: 'join', nick: 'Q', invite: inv.phrase })
  ])
  await until(() => failed(P).length > 0 && failed(Q).length > 0, 45000, 'both refused')
  assert.equal(opened(P).length + opened(Q).length, 0, 'two lookers do not start a room together')
  assert.equal(O.treeRoom(), room)
})

test('words of an open personal invite still get in without the link part, and nobody online means a clear error', { timeout: 240000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Open' })
  await until(() => O.last('invite-created'), 20000)
  const room = O.treeRoom()
  const inv = await O.invite()
  const A = mk('A')
  assert.equal(await joinWith(A, { phrase: inv.phrase }), room, 'plain words reach the room while a member is online')

  // an invite nobody can serve any more (everyone left)
  const inv2 = await O.invite()
  await O.send({ cmd: 'leave', room })
  await A.send({ cmd: 'leave', room })
  const X = mk('X')
  await X.send({ cmd: 'join', nick: 'X', invite: inv2.phrase })
  await until(() => X.events.some((e) => e.ev === 'join-error'), 45000, 'told nobody accepted')
  assert.ok(!X.events.some((e) => e.ev === 'room-opened'), 'no room opened')
})

test('the owner changes the report settings and keeps every point; members read them but cannot change them', { timeout: 240000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Rules' })
  await until(() => O.last('invite-created'), 20000)
  const room = O.treeRoom()
  const A = mk('A'); await joinWith(A, O.last('invite-created'))
  const S = mk('S'); await joinWith(S, await O.invite())
  // everyone sees who the owner invited; the owner removes a spammer they invited and keeps their points
  await until(() => A.view()?.ownerInvited?.length === 2, 25000, 'the owner-invited list reached a member')
  assert.ok(A.view().nodes.find((n) => n.ipk === A.ipk).byOwner)
  await O.send({ cmd: 'tree-prune', room, target: S.ipk, branch: false, spam: true })
  await until(() => O.view()?.nodes.find((n) => n.ipk === S.ipk)?.banned, 25000, 'S removed')
  assert.equal(O.view().points, null, 'no number for the owner')
  assert.equal(O.view().ownerExempt, true)
  assert.deepEqual(O.view().ledger, [])
  // the owner changes the settings; a member's attempt is refused locally and changes nothing
  await O.send({ cmd: 'tree-rules', room, stake: 8, bonus: 12, votesToSkip: 2, quota: 4 })
  await until(() => A.view()?.rules.stake === 8 && A.view().rules.quota === 4, 25000, 'the member sees the new settings')
  assert.equal(A.view().rules.bonus, 12)
  await A.send({ cmd: 'tree-rules', room, stake: 1 })
  await sleep(1500)
  assert.equal(O.view().rules.stake, 8)
  assert.ok(A.events.some((e) => e.ev === 'toast' && /not allowed/.test(e.text)))
  // out-of-range values are clamped
  await O.send({ cmd: 'tree-rules', room, stake: 999, votesToSkip: 0 })
  await until(() => O.view()?.rules.stake === 50 && O.view().rules.votesToSkip === 1, 25000, 'clamped to the bounds')
  // reset
  await O.send({ cmd: 'tree-rules', room, reset: true })
  await until(() => A.view()?.rules.stake === 5 && A.view().rules.quota === 10, 25000, 'back to the defaults on every device')
})

test('a joiner admitted by one member does not trigger a "refused" warning on the other members that served the same invite', { timeout: 240000 }, async (t) => {
  const { default: Hyperswarm } = await import('hyperswarm')
  const { deriveInviteKeys } = await import('../lib/invite.mjs')
  const { makeProof } = await import('../lib/auth.mjs')
  const { testnet, mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Late' })
  await until(() => O.last('invite-created'), 20000)
  const A = mk('A'); await joinWith(A, O.last('invite-created'))
  await until(() => A.sees(O) && O.sees(A), 25000)
  // O makes an invite; A also serves it (every member can be the gate)
  const inv = await O.invite()
  await sleep(3000) // the invite reaches A
  const keys = deriveInviteKeys(inv.phrase)
  // a late joiner: it has connections open to both gates, but sends its proof only after the invite was used
  const sockets = []
  const raw = new Hyperswarm({ bootstrap: testnet.bootstrap })
  t.after(async () => { await raw.destroy().catch(() => {}) })
  raw.on('connection', (socket) => { socket.on('error', () => {}); sockets.push(socket) })
  raw.join(keys.topic, { client: true, server: false })
  await until(() => sockets.length >= 2, 30000, 'connected to both gates')
  const B = mk('B'); await joinWith(B, inv)
  await until(() => O.view().nodes.some((n) => n.ipk === B.ipk), 25000, 'B joined')
  await sleep(4000) // the join reaches A
  const before = new Map([O, A].map((p) => [p, p.events.length]))
  for (const s of sockets) s.write(JSON.stringify({ ch: 'auth', t: 'proof', proof: makeProof(keys.secret, s.handshakeHash, s.publicKey) }) + '\n')
  await sleep(2500)
  for (const p of [O, A]) assert.deepEqual(p.events.slice(before.get(p)).filter((e) => e.ev === 'security'), [], p.name + ' got no security warning for a late joiner of a used invite')
  // a device that does not know any invite is still reported
  const inv2 = await O.invite()
  const keys2 = deriveInviteKeys(inv2.phrase)
  const stranger2 = new Hyperswarm({ bootstrap: testnet.bootstrap })
  t.after(async () => { await stranger2.destroy().catch(() => {}) })
  stranger2.on('connection', (socket) => { socket.on('error', () => {}); socket.write(JSON.stringify({ ch: 'auth', t: 'proof', proof: makeProof(Buffer.alloc(32, 7), socket.handshakeHash, socket.publicKey) }) + '\n') })
  stranger2.join(keys2.topic, { client: true, server: false })
  await until(() => O.events.some((e) => e.ev === 'security' && e.kind === 'wrong-secret'), 30000, 'a real wrong secret is still shown')
})

test('the owner gives a member more invites and resets them; the member sees the new count', { timeout: 240000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'TopUp' })
  await until(() => O.last('invite-created'), 20000)
  const room = O.treeRoom()
  await O.send({ cmd: 'tree-rules', room, quota: 1 })
  const A = mk('A'); await joinWith(A, O.last('invite-created'))
  await until(() => A.view()?.rules.quota === 1, 25000, 'A sees quota 1')
  await A.invite()
  await until(() => A.view()?.invitesLeft === 0, 25000, 'A used their one invite')
  await A.send({ cmd: 'invite-create', room })
  assert.ok(A.events.some((e) => e.ev === 'toast' && /no invites left|can't create invites|invites left/i.test(e.text)))
  // a member's own request does nothing
  await A.send({ cmd: 'tree-invites-give', room, target: A.ipk, n: 5 })
  await sleep(1000)
  assert.equal(A.view().invitesLeft, 0)
  await O.send({ cmd: 'tree-invites-give', room, target: A.ipk, n: 3 })
  await until(() => A.view()?.invitesLeft === 3, 25000, 'A has 3 more')
  await A.invite()
  await until(() => A.view()?.invitesLeft === 2, 25000, 'one of them used')
  await O.send({ cmd: 'tree-invites-reset', room, target: A.ipk })
  await until(() => A.view()?.invitesLeft === 1, 25000, 'back to the quota of 1')
  assert.equal(O.view().nodes.find((n) => n.ipk === A.ipk).invitesMade, 0)
})

test('bogus signed tree records are rejected on ingest and cannot fill MAX_RECORDS', { timeout: 240000 }, async (t) => {
  const { default: Hyperswarm } = await import('hyperswarm')
  const { makeProof } = await import('../lib/auth.mjs')
  const { signHello } = await import('../lib/identity.mjs')
  const { roomKeys, makeRecord } = await import('../lib/tree.mjs')
  const { testnet, mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'DoSCheck' })
  await until(() => O.last('invite-created'), 20000)
  const A = mk('A'); await joinWith(A, O.last('invite-created'))
  await until(() => O.view()?.nodes.some((n) => n.ipk === A.ipk) && O.last('tree-save') && A.last('tree-save'), 25000, 'A joined')
  await sleep(1000)

  const savedBefore = O.last('tree-save').tree
  const room = savedBefore.room
  const countBefore = savedBefore.records.length
  const rk = roomKeys(savedBefore.key)

  // A rogue peer with the room key blasts 2,100 signed but invalid records (throwaway keys + unauthorized member records)
  const rogue = new Hyperswarm({ bootstrap: testnet.bootstrap })
  t.after(async () => { await rogue.destroy().catch(() => {}) })
  const rogueId = generateIdentity()
  let sent = false
  rogue.on('connection', (socket) => {
    socket.on('error', () => {})
    if (sent) return
    sent = true
    const appId = 'rogue1234567'
    socket.write(JSON.stringify({ ch: 'auth', t: 'proof', proof: makeProof(rk.secret, socket.handshakeHash, socket.publicKey) }) + '\n')
    socket.write(JSON.stringify({ ch: 'sys', t: 'hello', id: appId, nick: 'Rogue', ipk: rogueId.id, isig: signHello(rogueId, socket.handshakeHash, socket.publicKey, socket.remotePublicKey, appId) }) + '\n')
    const junk = []
    const now = Date.now()
    for (let i = 0; i < 2100; i++) {
      const k = i % 2 === 0 ? generateIdentity() : A.identity
      junk.push(i % 2 === 0
        ? makeRecord(k, room, 'cancel', { inv: i.toString(16).padStart(32, '0') }, now - 5000 + (i % 1000))
        : makeRecord(k, room, 'role', { target: A.ipk, role: 'admin' }, now - 5000 + i)
      )
    }
    for (let i = 0; i < junk.length; i += 40) {
      socket.write(JSON.stringify({ ch: 'tree', t: 'recs', uid: 'junk-' + i, recs: junk.slice(i, i + 40) }) + '\n')
    }
  })
  rogue.join(rk.topic, { client: true, server: false })
  await until(() => sent, 25000, 'rogue connected and sent junk')
  await sleep(3000)

  assert.equal(O.last('tree-save').tree.records.length, countBefore, 'owner stored none of the invalid records')
  assert.equal(A.last('tree-save').tree.records.length, countBefore, 'member received none of the invalid records')

  // The log is still open: a real invite and join succeed
  const inv2 = await O.invite()
  const B = mk('B'); await joinWith(B, inv2)
  await until(() => O.view()?.nodes.some((n) => n.ipk === B.ipk) && A.sees(B), 25000, 'B still joins after DoS attempt')
})

test('delta sync + pacing syncs a large log (>12 large chunks) without tripping the rate limiter', { timeout: 240000 }, async (t) => {
  const { makeInviteNote, logHeads, recordId } = await import('../lib/tree.mjs')
  const { generateInvite, deriveInviteKeys } = await import('../lib/invite.mjs')
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'LargeSync' })
  await until(() => O.last('invite-created'), 20000)
  const A = mk('A'); await joinWith(A, O.last('invite-created'))
  await until(() => O.view()?.nodes.some((n) => n.ipk === A.ipk) && O.last('tree-save') && A.last('tree-save'), 25000, 'A joined')
  await sleep(500)

  // Save A's tree, disconnect A, then grow O's log with 1600 group invites (~600 KiB, >15 chunks > RATE_BURST) (14+ chunks > RATE_BURST)
  const savedA = A.last('tree-save').tree
  const room = savedA.room
  await A.send({ cmd: 'leave', room })
  await until(() => A.last('room-closed'), 15000, 'A left')

  const savedO = O.last('tree-save').tree
  await O.send({ cmd: 'leave', room })
  await until(() => O.last('room-closed'), 15000, 'O left')

  const recs = [...savedO.records]
  let ts = Date.now() - 600000
  for (let i = 0; i < 1600; i++) {
    const keys = deriveInviteKeys(generateInvite('standard').phrase)
    const note = makeInviteNote(O.identity, room, keys, { kind: 'group', label: 'group-sync-test-' + String(i).padStart(4, '0') + '-' + 'x'.repeat(30), ts: ts + i * 100, p: logHeads(recs, room) })
    recs.push(note)
  }
  const bigTreeO = { ...savedO, records: recs }
  await O.send({ cmd: 'join', tree: bigTreeO, nick: 'Owner', owner: true, ownerKey: O.ipk })
  await until(() => O.view()?.recordCount === recs.length, 25000, 'O reopened with big log')

  // Reopen A with its small log: delta sync + pacing transfers all 1600 missing records with 0 flood warnings
  const secBeforeO = O.events.filter((e) => e.ev === 'security').length
  const secBeforeA = A.events.filter((e) => e.ev === 'security').length
  await A.send({ cmd: 'join', tree: savedA, nick: 'A', ownerKey: O.ipk })
  await until(() => A.last('tree-save')?.tree.records.length === recs.length, 60000, 'A synced all 1600 missing records')

  assert.equal(O.events.filter((e) => e.ev === 'security').length, secBeforeO, 'O got no flood/security warning')
  assert.equal(A.events.filter((e) => e.ev === 'security').length, secBeforeA, 'A got no flood/security warning')
})
