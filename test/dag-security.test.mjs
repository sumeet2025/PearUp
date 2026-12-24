import test from 'node:test'
import assert from 'node:assert/strict'
import { generateIdentity } from '../lib/identity.mjs'
import { generateInvite, deriveInviteKeys } from '../lib/invite.mjs'
import {
  makeGenesis, makeInviteNote, makeJoin, makeRecord, makeReport,
  evaluateTree, recordId, logHeads, TREE_VERSION
} from '../lib/tree.mjs'

function setupDag () {
  let ts = 1700000000000
  const tick = () => (ts += 1000)
  const O = generateIdentity()
  const g = makeGenesis(O, { nick: 'Owner', ts: tick() })
  const room = g.b.room
  const recs = [g]
  const heads = () => logHeads(recs, room)
  const add = (who, t, fields = {}, customTs = tick(), p = heads()) => {
    const r = makeRecord(who, room, t, { ...fields, ...(p ? { p } : {}) }, customTs)
    recs.push(r)
    return r
  }
  const join = (inviter, nick, p = heads()) => {
    const who = generateIdentity()
    const keys = deriveInviteKeys(generateInvite('standard').phrase)
    const note = makeInviteNote(inviter, room, keys, { ts: tick(), p })
    recs.push(note)
    const j = makeJoin(who, room, note, keys, { nick, ts: tick(), p: [recordId(note.b)] })
    recs.push(j)
    return who
  }
  const ev = (reader = O) => evaluateTree(recs, { room, reader })
  return { O, room, recs, heads, add, join, ev, tick, now: () => ts }
}

test('security #17: backdated invite after owner or admin revokes invite rights is rejected', () => {
  const w = setupDag()
  const A = w.join(w.O, 'Alice')
  const Adm = w.join(w.O, 'Admin')
  const B = w.join(w.O, 'Bob')
  w.add(w.O, 'role', { target: Adm.id, role: 'admin' })
  const oldHeads = w.heads()
  const T1 = w.now() + 100
  w.tick()
  // Owner revokes Alice's invite rights at T2; Admin revokes Bob's invite rights at T2
  w.add(w.O, 'rights', { target: A.id, invite: false })
  w.add(Adm, 'rights', { target: B.id, invite: false })

  // Alice and Bob try to backdate invites to T1 < T2 using old heads (or no p at all)
  const k1 = deriveInviteKeys(generateInvite('standard').phrase)
  const bad1 = makeInviteNote(A, w.room, k1, { ts: T1, p: oldHeads })
  const k2 = deriveInviteKeys(generateInvite('standard').phrase)
  const bad2 = makeInviteNote(A, w.room, k2, { ts: T1, p: null })
  const k3 = deriveInviteKeys(generateInvite('standard').phrase)
  const bad3 = makeInviteNote(B, w.room, k3, { ts: T1, p: oldHeads })
  w.recs.push(bad1, bad2, bad3)

  const st = w.ev()
  assert.equal(st.notes.has(recordId(bad1.b)), false, 'owner-revoked backdated invite with old p rejected')
  assert.equal(st.notes.has(recordId(bad2.b)), false, 'owner-revoked backdated invite without p rejected')
  assert.equal(st.notes.has(recordId(bad3.b)), false, 'admin-revoked backdated invite rejected')

  // Re-grant descending from the revocation allows Alice to invite again
  w.add(w.O, 'rights', { target: A.id, invite: true })
  const k4 = deriveInviteKeys(generateInvite('standard').phrase)
  const good = makeInviteNote(A, w.room, k4, { ts: w.tick(), p: w.heads() })
  w.recs.push(good)
  assert.equal(w.ev().notes.has(recordId(good.b)), true, 'invite after re-grant succeeds')
})

test('security #17: demoted admin cannot backdate group links, prunes, or invgive', () => {
  const w = setupDag()
  const Adm = w.join(w.O, 'Admin')
  const A = w.join(w.O, 'Alice')
  const all = { stake: 5, bonus: 5, appeal: 10, appealStep: 10, overturned: 15, spammerInvited: 30, noInvites: 50, flag: 20, minReport: 5, voters: 5, votesToSkip: 3, openReports: 5, adminInvites: 1, quota: 10 }
  w.add(w.O, 'role', { target: Adm.id, role: 'admin' })
  w.add(w.O, 'rules', all)
  const oldHeads = w.heads()
  const T1 = w.now() + 100
  w.tick()
  // Owner demotes Adm at T2
  w.add(w.O, 'role', { target: Adm.id, role: 'member' })

  // Adm tries to backdate a group link, a prune of Alice, and an invgive to T1 < T2
  const gk = deriveInviteKeys(generateInvite('standard').phrase)
  const badGrp = makeInviteNote(Adm, w.room, gk, { ts: T1, group: 5, p: oldHeads })
  const badPrune = makeRecord(Adm, w.room, 'prune', { target: A.id, branch: false, spam: false, keep: [], p: oldHeads }, T1)
  const badGive = makeRecord(Adm, w.room, 'invgive', { target: A.id, n: 10, p: oldHeads }, T1)
  w.recs.push(badGrp, badPrune, badGive)

  const st = w.ev()
  assert.equal(st.notes.has(recordId(badGrp.b)), false, 'backdated group link rejected')
  assert.equal(st.banned.has(A.id), false, 'backdated prune rejected')
  assert.equal(st.nodes.get(A.id).extraInvites, 0, 'backdated invgive rejected')
})

test('security #17: pruned member cannot backdate invites or reports', () => {
  const w = setupDag()
  const A = w.join(w.O, 'Alice')
  const B = w.join(w.O, 'Bob')
  const oldHeads = w.heads()
  const T1 = w.now() + 100
  w.tick()
  w.add(w.O, 'prune', { target: A.id, branch: false, spam: false, keep: [] })

  const k = deriveInviteKeys(generateInvite('standard').phrase)
  const badInv = makeInviteNote(A, w.room, k, { ts: T1, p: oldHeads })
  const badRep = makeReport(A, w.ev(), { target: B.id, reason: 'spam', p: oldHeads }, T1)
  w.recs.push(badInv, badRep)

  const st = w.ev()
  assert.equal(st.notes.has(recordId(badInv.b)), false, 'pruned member backdated invite rejected')
  assert.equal(st.reports.has(recordId(badRep.b)), false, 'pruned member backdated report rejected')
})

test('security #17: honest offline member (not revoked) still syncs invites made with old heads', () => {
  const w = setupDag()
  const A = w.join(w.O, 'Alice')
  const C = w.join(w.O, 'Carol')
  const offlineHeads = w.heads()
  const T1 = w.now() + 100
  w.tick()
  // Owner revokes Alice while Carol is offline
  w.add(w.O, 'rights', { target: A.id, invite: false })
  // Carol created an invite while offline at T1 with old heads, and syncs later
  const k = deriveInviteKeys(generateInvite('standard').phrase)
  const carolInv = makeInviteNote(C, w.room, k, { ts: T1, p: offlineHeads })
  w.recs.push(carolInv)
  assert.equal(w.ev().notes.has(recordId(carolInv.b)), true, 'honest offline Carol invite is accepted')
})

test('security #17: backdating around a rules change cannot bypass the new rules', () => {
  const w = setupDag()
  const Adm = w.join(w.O, 'Admin')
  const A = w.join(w.O, 'Alice')
  const all = { stake: 5, bonus: 5, appeal: 10, appealStep: 10, overturned: 15, spammerInvited: 30, noInvites: 50, flag: 20, minReport: 5, voters: 5, votesToSkip: 3, openReports: 5, adminInvites: 1, quota: 10 }
  w.add(w.O, 'role', { target: Adm.id, role: 'admin' })
  w.add(w.O, 'rules', all)
  const oldHeads = w.heads()
  const T1 = w.now() + 100
  w.tick()
  // Owner turns off adminInvites
  w.add(w.O, 'rules', { ...all, adminInvites: 0 })
  // Admin tries to backdate invgive to T1 < T2 with old heads
  const badGive = makeRecord(Adm, w.room, 'invgive', { target: A.id, n: 5, p: oldHeads }, T1)
  w.recs.push(badGive)
  assert.equal(w.ev().nodes.get(A.id).extraInvites, 0, 'backdated invgive sees the new rules and is rejected')
})

test('security #17: existing v4 logs migrate cleanly to v5 and block post-upgrade backdating', () => {
  let ts = 1700000000000
  const tick = () => (ts += 1000)
  const O = generateIdentity()
  const A = generateIdentity()
  const B = generateIdentity()
  // Build a historical v4 room log (no `p` fields)
  const g = makeRecord(O, '00000000', 'genesis', { v: 4, nonce: '0'.repeat(32), nick: 'Owner' }, tick())
  // Use real roomIdFor from makeGenesis with v: 4
  const g5 = makeGenesis(O, { nick: 'Owner', ts: tick() })
  const room = g5.b.room
  const g4 = makeRecord(O, room, 'genesis', { v: 4, nonce: g5.b.nonce, nick: 'Owner' }, g5.b.ts)
  const k1 = deriveInviteKeys(generateInvite('standard').phrase)
  const n1 = makeInviteNote(O, room, k1, { ts: tick() })
  // Re-sign n1 as v4 without p
  const n1v4 = makeRecord(O, room, 'invite', { v: 4, topic: n1.b.topic, kh: n1.b.kh, ipub: n1.b.ipub, exp: n1.b.exp, mode: n1.b.mode }, n1.b.ts)
  const j1 = makeJoin(A, room, n1v4, k1, { nick: 'Alice', ts: tick() })
  const j1v4 = makeRecord(A, room, 'join', { v: 4, inv: j1.b.inv, isig: j1.b.isig, nick: 'Alice' }, j1.b.ts)
  // Alice also invited Bob in v4
  const k2 = deriveInviteKeys(generateInvite('standard').phrase)
  const n2 = makeInviteNote(A, room, k2, { ts: tick() })
  const n2v4 = makeRecord(A, room, 'invite', { v: 4, topic: n2.b.topic, kh: n2.b.kh, ipub: n2.b.ipub, exp: n2.b.exp, mode: n2.b.mode }, n2.b.ts)
  const j2 = makeJoin(B, room, n2v4, k2, { nick: 'Bob', ts: tick() })
  const j2v4 = makeRecord(B, room, 'join', { v: 4, inv: j2.b.inv, isig: j2.b.isig, nick: 'Bob' }, j2.b.ts)

  const recs = [g4, n1v4, j1v4, n2v4, j2v4]
  assert.equal(evaluateTree(recs, { room }).nodes.size, 3, 'v4 log replays cleanly')

  // Room upgrades to v5: owner revokes Alice's invite rights with a v5 causal record
  const T1 = ts + 100
  tick()
  const rev = makeRecord(O, room, 'rights', { target: A.id, invite: false, p: logHeads(recs, room) }, tick())
  recs.push(rev)
  assert.equal(rev.b.v, TREE_VERSION)

  // Alice tries to backdate BOTH a v5 invite and a forged v4 invite to T1 < rev.ts
  const k3 = deriveInviteKeys(generateInvite('standard').phrase)
  const badV5 = makeInviteNote(A, room, k3, { ts: T1, p: [recordId(j1v4.b)] })
  const k4 = deriveInviteKeys(generateInvite('standard').phrase)
  const tmp = makeInviteNote(A, room, k4, { ts: T1 })
  const badV4 = makeRecord(A, room, 'invite', { v: 4, topic: tmp.b.topic, kh: tmp.b.kh, ipub: tmp.b.ipub, exp: tmp.b.exp, mode: tmp.b.mode }, T1)
  recs.push(badV5, badV4)

  const st = evaluateTree(recs, { room })
  assert.equal(st.nodes.size, 3, 'existing v4 members Alice and Bob stay in the tree')
  assert.equal(st.notes.has(recordId(badV5.b)), false, 'backdated v5 invite after upgrade rejected')
  assert.equal(st.notes.has(recordId(badV4.b)), false, 'backdated forged v4 invite after upgrade rejected')
  assert.ok(g)
})
