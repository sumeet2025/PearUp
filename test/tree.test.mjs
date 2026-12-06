import test from 'node:test'
import assert from 'node:assert/strict'
import './helpers.mjs' // cheap KDF parameters
import { generateIdentity } from '../lib/identity.mjs'
import { generateInvite, deriveInviteKeys } from '../lib/invite.mjs'
import {
  makeGenesis, makeInviteNote, makeJoin, makeRecord, evaluateTree, acceptRecord, cleanRecord,
  verifyRecord, recordId, roomIdFor, counters, alertsFor, alertRecipients, activeNotes, treeView,
  canInvite, canReport, isBannedIn, autoActions, redeemSig, makeReport, reportJudges, openReportCount
} from '../lib/tree.mjs'

// A little world: an owner, a room, and helpers that add members by invite.
function world () {
  const owner = generateIdentity()
  const g = makeGenesis(owner, { name: 'Test', ts: 1000 })
  const room = g.b.room
  const recs = [g]
  let t = 2000
  const ids = { owner }
  const tick = () => (t += 10)
  // reports are sealed: the device evaluating them only sees the ones it is a judge of
  // (the owner, unless a test says otherwise)
  const eval_ = (reader = owner) => evaluateTree(recs, { room, reader })
  function invite (by, opts = {}) {
    const keys = deriveInviteKeys(generateInvite(opts.mode || 'standard').phrase)
    const note = makeInviteNote(by, room, keys, { ts: opts.ts ?? tick(), ...opts })
    recs.push(note)
    return { note, keys }
  }
  function join (inviter, name, opts = {}) {
    const me = generateIdentity()
    const { note, keys } = invite(inviter)
    const j = makeJoin(me, room, note, keys, { nick: name, ts: opts.ts ?? tick() })
    recs.push(j)
    ids[name] = me
    return me
  }
  const report = (by, f) => { const r = makeReport(by, evaluateTree(recs, { room }), f, tick()); recs.push(r); return r }
  const add = (by, type, fields) => { const r = makeRecord(by, room, type, fields, tick()); recs.push(r); return r }
  return { owner, room, recs, ids, invite, join, add, report, eval: eval_, tick }
}

test('records: signatures, schema and room binding', () => {
  const w = world()
  const a = generateIdentity()
  const r = makeRecord(a, w.room, 'role', { target: w.owner.id, role: 'admin' }, 5)
  assert.equal(verifyRecord(r), true)
  assert.ok(acceptRecord(r, w.room))
  assert.equal(acceptRecord(r, 'deadbeef'), null, 'bound to its room')
  const forged = { b: { ...r.b, role: 'member' }, s: r.s }
  assert.equal(acceptRecord(forged, w.room), null, 'a changed field breaks the signature')
  const imposter = { b: { ...r.b, by: generateIdentity().id }, s: r.s }
  assert.equal(acceptRecord(imposter, w.room), null)
  assert.equal(cleanRecord({ b: { ...r.b, t: 'nope' }, s: r.s }), null)
  assert.equal(acceptRecord(makeRecord(a, w.room, 'role', { target: w.owner.id, role: 'admin' }, Date.now() + 3600e3), w.room, Date.now()), null, 'far-future records are refused')
  // the genesis fixes the room id from the owner key
  assert.equal(roomIdFor(w.owner.id, w.recs[0].b.nonce), w.room)
})

test('invite tree: joins chain back to the owner and verify without the owner', () => {
  const w = world()
  const a = w.join(w.owner, 'A')
  const b = w.join(a, 'B')
  const c = w.join(b, 'C')
  const st = w.eval()
  assert.equal(st.owner, w.owner.id)
  assert.equal(st.nodes.get(a.id).parent, w.owner.id)
  assert.equal(st.nodes.get(b.id).parent, a.id)
  assert.equal(st.nodes.get(c.id).parent, b.id)
  // any order of arrival gives the same tree
  const shuffled = [...w.recs].reverse()
  const st2 = evaluateTree(shuffled, { room: w.room })
  assert.deepEqual([...st2.nodes.keys()].sort(), [...st.nodes.keys()].sort())
  // a wrong owner pin finds no genesis
  assert.equal(evaluateTree(w.recs, { room: w.room, owner: a.id }).owner, null)
})

test('invites: single use, expiry, redeem tag, cancel and quota', () => {
  const w = world()
  const a = w.join(w.owner, 'A')
  const { note, keys } = w.invite(a)
  const x = generateIdentity()
  const y = generateIdentity()
  w.recs.push(makeJoin(x, w.room, note, keys, { ts: w.tick() }))
  w.recs.push(makeJoin(y, w.room, note, keys, { ts: w.tick() }))
  let st = w.eval()
  assert.ok(st.nodes.has(x.id), 'first redeem wins')
  assert.ok(!st.nodes.has(y.id), 'second redeem of the same invite is refused')

  // expired
  const { note: n2, keys: k2 } = w.invite(a, { ttl: 60e3 })
  const z = generateIdentity()
  w.recs.push(makeJoin(z, w.room, n2, k2, { ts: n2.b.exp + 1 }))
  // wrong redeem signature: a member who holds the gate key but not the words
  const { note: n3 } = w.invite(a)
  const q = generateIdentity()
  const bad = makeRecord(q, w.room, 'join', { inv: recordId(n3.b), isig: redeemSig(Buffer.alloc(32, 7), w.room, recordId(n3.b), q.id) }, w.tick())
  w.recs.push(bad)
  // cancelled before use
  const { note: n4, keys: k4 } = w.invite(a)
  w.add(a, 'cancel', { inv: recordId(n4.b) })
  const r4 = generateIdentity()
  w.recs.push(makeJoin(r4, w.room, n4, k4, { ts: w.tick() }))
  st = w.eval()
  assert.ok(!st.nodes.has(z.id), 'expired invite refused')
  assert.ok(!st.nodes.has(q.id), 'bad redeem tag refused')
  assert.ok(!st.nodes.has(r4.id), 'cancelled invite refused')
  assert.deepEqual(activeNotes(st, n2.b.exp + 1).map((n) => n.id), [recordId(n3.b)], 'only the unredeemed, unexpired invite is still open')

  // quota: default 10 for members
  const w2 = world()
  const m = w2.join(w2.owner, 'M')
  for (let i = 0; i < 12; i++) w2.invite(m)
  const st2 = w2.eval()
  assert.equal([...st2.notes.values()].filter((n) => n.by === m.id).length, 10)
  assert.equal(treeView(st2, m.id).invitesLeft, 0)
  // the owner has no quota
  for (let i = 0; i < 12; i++) w2.invite(w2.owner)
  assert.equal([...w2.eval().notes.values()].filter((n) => n.by === w2.owner.id).length, 13)
})

test('pruning permissions: owner, admins and inviters', () => {
  const w = world()
  const a = w.join(w.owner, 'A')
  const b = w.join(a, 'B')
  const c = w.join(b, 'C')
  const d = w.join(w.owner, 'D')
  const adm = w.join(w.owner, 'Adm')
  w.add(w.owner, 'role', { target: adm.id, role: 'admin' })
  const sub = w.join(a, 'Sub') // A's other invitee, made an admin
  w.add(w.owner, 'role', { target: sub.id, role: 'admin' })

  // inviters can't prune upward or sideways
  w.add(b, 'prune', { target: a.id, branch: false, spam: false, keep: [] })
  w.add(b, 'prune', { target: d.id, branch: false, spam: false, keep: [] })
  // a member can't prune an admin, and admins can't prune each other or the owner
  w.add(a, 'prune', { target: sub.id, branch: false, spam: false, keep: [] })
  w.add(adm, 'prune', { target: sub.id, branch: false, spam: false, keep: [] })
  w.add(adm, 'prune', { target: w.owner.id, branch: false, spam: false, keep: [] })
  let st = w.eval()
  for (const x of [a, d, sub, w.owner]) assert.equal(isBannedIn(st, x.id), false)

  // an inviter prunes its own branch (B and C)
  w.add(a, 'prune', { target: b.id, branch: true, spam: false, keep: [] })
  st = w.eval()
  assert.equal(isBannedIn(st, b.id), true)
  assert.equal(isBannedIn(st, c.id), true)
  // an admin prunes A's whole branch; the admin under A is kept automatically
  w.add(adm, 'prune', { target: a.id, branch: true, spam: false, keep: [] })
  st = w.eval()
  assert.equal(isBannedIn(st, a.id), true)
  assert.equal(isBannedIn(st, sub.id), false, 'an admin inside the branch is kept')
  // a banned member can't act any more
  w.add(a, 'prune', { target: d.id, branch: false, spam: false, keep: [] })
  assert.equal(isBannedIn(w.eval(), d.id), false)
})

test('prune keeps chosen descendants, and the owner can undo any prune', () => {
  const w = world()
  const a = w.join(w.owner, 'A')
  const b = w.join(a, 'B')
  const b2 = w.join(b, 'B2')
  const c = w.join(a, 'C')
  const p = w.add(w.owner, 'prune', { target: a.id, branch: true, spam: false, keep: [b.id] })
  let st = w.eval()
  assert.equal(isBannedIn(st, a.id), true)
  assert.equal(isBannedIn(st, c.id), true)
  assert.equal(isBannedIn(st, b.id), false, 'kept')
  assert.equal(isBannedIn(st, b2.id), false, 'kept with its own subtree')
  // only the owner can undo
  w.add(b, 'unprune', { prune: recordId(p.b) })
  assert.equal(isBannedIn(w.eval(), a.id), true)
  w.add(w.owner, 'unprune', { prune: recordId(p.b) })
  st = w.eval()
  assert.equal(isBannedIn(st, a.id), false)
  assert.equal(isBannedIn(st, c.id), false)
  assert.equal(treeView(st, w.owner.id).prunes[0].undone.by, w.owner.id, 'the undo shows in the log')
})

test('rights: revoke invites without kicking; inviters only for their own descendants', () => {
  const w = world()
  const a = w.join(w.owner, 'A')
  const b = w.join(a, 'B')
  const d = w.join(w.owner, 'D')
  w.add(b, 'rights', { target: a.id, invite: false }) // upward: ignored
  w.add(a, 'rights', { target: d.id, invite: false }) // sideways: ignored
  w.add(a, 'rights', { target: b.id, invite: false })
  const st = w.eval()
  assert.equal(canInvite(st, a.id), true)
  assert.equal(canInvite(st, d.id), true)
  assert.equal(canInvite(st, b.id), false)
  assert.equal(isBannedIn(st, b.id), false, 'still a member')
  w.invite(b)
  assert.equal([...w.eval().notes.values()].filter((n) => n.by === b.id).length, 0, 'their new invites are refused')
})

test('spam reports: validation, alerts and counters', () => {
  const w = world()
  const adm = w.join(w.owner, 'Adm')
  w.add(w.owner, 'role', { target: adm.id, role: 'admin' })
  const a = w.join(w.owner, 'A')
  const b = w.join(a, 'B')
  const s = w.join(b, 'S')
  const outsider = generateIdentity()
  w.report(outsider, { target: s.id, reason: 'spam' }) // not a member
  w.report(s, { target: s.id, reason: 'spam' }) // self
  const r1 = w.report(a, { target: s.id, uid: 'm1', text: 'buy coins', reason: 'spam' })
  w.report(a, { target: s.id, uid: 'm1', text: 'buy coins', reason: 'spam' }) // duplicate
  w.report(adm, { target: s.id, uid: 'm2', reason: 'spam' })
  const st = w.eval()
  assert.equal(st.reports.size, 2)
  assert.ok(st.reports.has(recordId(r1.b)))
  // alerts: owner, admins and the inviter chain (B, A) up to the owner
  const who = alertRecipients(st, s.id)
  for (const x of [w.owner, adm, a, b]) assert.ok(who.has(x.id))
  assert.ok(!who.has(s.id))
  assert.equal(alertsFor(st, b.id).length, 2)
  assert.equal(alertsFor(st, s.id).length, 0)
  const { per, branch } = counters(st)
  assert.equal(per.get(s.id).reports, 2)
  assert.equal(per.get(a.id).reportsMade, 1)
  assert.equal(branch.get(a.id).reports, 2, 'branch totals include descendants')
  // counters are only shown to the owner and admins
  assert.ok(treeView(st, adm.id).nodes.find((n) => n.ipk === s.id).counts)
  assert.equal(treeView(st, b.id).nodes.find((n) => n.ipk === s.id).counts, null)
})

test('policy: 2 confirmed spammers revoke invites, 5 remove the inviter; owner can undo', () => {
  const w = world()
  const inviter = w.join(w.owner, 'Inv')
  const keepMe = w.join(inviter, 'Good')
  const spammers = []
  for (let i = 0; i < 5; i++) spammers.push(w.join(inviter, 'S' + i))
  const confirm = (s) => {
    w.report(keepMe, { target: s.id, reason: 'spam' })
    return w.add(w.owner, 'prune', { target: s.id, branch: false, spam: true, keep: [] })
  }
  confirm(spammers[0])
  let st = w.eval()
  assert.equal(canInvite(st, inviter.id), true)
  const p2 = confirm(spammers[1])
  st = w.eval()
  assert.equal(canInvite(st, inviter.id), false, 'lost invite rights at 2')
  assert.equal(isBannedIn(st, inviter.id), false)
  assert.deepEqual(autoActions(st).map((x) => x.kind), ['invite'])
  // a non-spam prune doesn't count
  const other = w.join(w.owner, 'Other')
  const o1 = w.join(other, 'O1')
  w.add(w.owner, 'prune', { target: o1.id, branch: false, spam: false, keep: [] })
  assert.equal(canInvite(w.eval(), other.id), true)

  for (let i = 2; i < 5; i++) confirm(spammers[i])
  st = w.eval()
  assert.equal(isBannedIn(st, inviter.id), true, 'removed at 5')
  assert.equal(isBannedIn(st, keepMe.id), false, 'the inviter\'s good invitee stays')
  assert.equal(counters(st).per.get(inviter.id).spammersInvited, 5)
  assert.equal(counters(st).branch.get(inviter.id).confirmed, 5)

  // owner override undoes the automatic removal (but not the revoke)
  w.add(w.owner, 'override', { target: inviter.id, what: 'remove' })
  st = w.eval()
  assert.equal(isBannedIn(st, inviter.id), false)
  assert.equal(canInvite(st, inviter.id), false)
  // undoing a spam prune lowers the count
  w.add(w.owner, 'override', { target: inviter.id, what: 'invite' })
  assert.equal(canInvite(w.eval(), inviter.id), true)

  // an admin can't override
  const w2 = world()
  const i2 = w2.join(w2.owner, 'I2')
  const adm = w2.join(w2.owner, 'Adm')
  w2.add(w2.owner, 'role', { target: adm.id, role: 'admin' })
  const s1 = w2.join(i2, 'S1'); const s2 = w2.join(i2, 'S2')
  w2.add(adm, 'prune', { target: s1.id, branch: false, spam: true, keep: [] })
  const pp = w2.add(adm, 'prune', { target: s2.id, branch: false, spam: true, keep: [] })
  w2.add(adm, 'override', { target: i2.id, what: 'invite' })
  assert.equal(canInvite(w2.eval(), i2.id), false)
  w2.add(w2.owner, 'unprune', { prune: recordId(pp.b) })
  assert.equal(canInvite(w2.eval(), i2.id), true, 'undoing a spam prune un-confirms the spammer')
  assert.ok(p2)
})

test('policy: false reports cost the right to report; thresholds are owner settings', () => {
  const w = world()
  const adm = w.join(w.owner, 'Adm')
  w.add(w.owner, 'role', { target: adm.id, role: 'admin' })
  const r = w.join(w.owner, 'Reporter')
  const victims = [0, 1, 2, 3].map((i) => w.join(w.owner, 'V' + i))
  for (let i = 0; i < 3; i++) {
    const rep = w.report(r, { target: victims[i].id, reason: 'spam' })
    w.add(adm, 'dismiss', { report: recordId(rep.b) })
  }
  w.report(r, { target: victims[3].id, reason: 'spam' })
  let st = w.eval()
  assert.equal(canReport(st, r.id), false)
  assert.equal([...st.reports.values()].filter((x) => x.by === r.id).length, 3, 'the 4th report is refused')
  assert.equal(counters(st).per.get(r.id).falseReports, 3)
  // a member can't dismiss
  const rep2 = w.report(victims[0], { target: victims[1].id })
  w.add(victims[2], 'dismiss', { report: recordId(rep2.b) })
  assert.equal(w.eval().reports.get(recordId(rep2.b)).dismissed, null)
  // owner undo
  w.add(w.owner, 'override', { target: r.id, what: 'report' })
  assert.equal(canReport(w.eval(), r.id), true)

  // owner changes the thresholds; others can't
  const w2 = world()
  const r2 = w2.join(w2.owner, 'R2')
  const v = w2.join(w2.owner, 'V')
  w2.add(r2, 'policy', { quota: 1, spamRevoke: 1, spamRemove: 1, falseReports: 1 })
  assert.equal(w2.eval().policy.falseReports, 3)
  w2.add(w2.owner, 'policy', { quota: 1, spamRevoke: 1, spamRemove: 2, falseReports: 1 })
  const rep = w2.report(r2, { target: v.id })
  w2.add(w2.owner, 'dismiss', { report: recordId(rep.b) })
  st = w2.eval()
  assert.equal(st.policy.falseReports, 1)
  assert.equal(canReport(st, r2.id), false)
})

test('a banned inviter\'s open invites stop working', () => {
  const w = world()
  const a = w.join(w.owner, 'A')
  const { note, keys } = w.invite(a)
  w.add(w.owner, 'prune', { target: a.id, branch: false, spam: false, keep: [] })
  const late = generateIdentity()
  w.recs.push(makeJoin(late, w.room, note, keys, { ts: w.tick() }))
  const st = w.eval()
  assert.ok(!st.nodes.has(late.id))
  assert.equal(activeNotes(st, 0).length, 0)
})

test('attribution: a join belongs to the member who signed the invite note, whoever relays it', () => {
  const w = world()
  const a = w.join(w.owner, 'A')
  // the owner makes a note; A holds a copy and the joiner uses it with A's help
  const { note, keys } = w.invite(w.owner)
  const u = generateIdentity()
  w.recs.push(makeJoin(u, w.room, note, keys, { nick: 'U', ts: w.tick() }))
  let st = w.eval()
  assert.equal(st.nodes.get(u.id).parent, w.owner.id)
  // a join that points at A's own note with the owner's words does not verify (the key comes from the words)
  const aNote = w.invite(a)
  const v = generateIdentity()
  w.recs.push(makeJoin(v, w.room, aNote.note, keys, { nick: 'V', ts: w.tick() }))
  st = w.eval()
  assert.equal(st.nodes.has(v.id), false, 'words of one invite cannot redeem another inviter\'s note')
  // and a member can't file a join for someone else
  const x = generateIdentity()
  const j = makeJoin(x, w.room, note, keys, { nick: 'X', ts: w.tick() })
  assert.equal(acceptRecord({ b: { ...j.b, by: a.id }, s: j.s }, w.room), null)
})

test('inviters judge reports about their own branch; the owner or an admin can overrule', () => {
  const w = world()
  const adm = w.join(w.owner, 'Adm')
  w.add(w.owner, 'role', { target: adm.id, role: 'admin' })
  const a = w.join(w.owner, 'A') // A -> B -> S
  const b = w.join(a, 'B')
  const s = w.join(b, 'S')
  const stranger = w.join(w.owner, 'Stranger')
  const rep = (by, uid) => w.report(by, { target: s.id, uid, reason: 'spam' })
  const r1 = rep(stranger, 'm1')
  const id1 = recordId(r1.b)
  let st = w.eval()
  // who may mark it "not spam": the inviter chain (B, A) and staff, nobody else
  const may = (who) => !!treeView(st, who.id).reports.find((r) => r.id === id1)?.canDismiss
  assert.equal(may(b), true)
  assert.equal(may(a), true, 'the chain above, not only the direct inviter')
  assert.equal(may(adm), true)
  assert.equal(may(w.owner), true)
  assert.equal(may(stranger), false)
  assert.equal(may(s), false)
  // B dismisses: logged, shown, counted - but the reporter is not penalised yet
  w.add(b, 'dismiss', { report: id1 })
  st = w.eval()
  assert.equal(st.reports.get(id1).dismissed.by, b.id)
  assert.equal(st.reports.get(id1).dismissed.staff, false)
  let c = counters(st)
  assert.equal(c.per.get(b.id).dismissals, 1)
  assert.equal(c.per.get(stranger.id).falseReports, 0, 'an inviter alone cannot make a false report count')
  // staff are told so they can look it over
  assert.ok(alertsFor(st, adm.id).some((r) => r.id === id1))
  assert.ok(treeView(st, adm.id).reports.find((r) => r.id === id1).review)
  assert.ok(!alertsFor(st, a.id).some((r) => r.id === id1), 'the chain is not alerted about a closed report')
  // the stranger dismissing others or non-chain members can't touch it; A can't re-dismiss
  w.add(a, 'dismiss', { report: id1 })
  assert.equal(w.eval().reports.get(id1).dismissed.by, b.id)
  // an admin overrules: the report is open again and now only staff can close it
  const re = w.add(adm, 'reopen', { report: id1 })
  st = w.eval()
  assert.equal(st.reports.get(id1).dismissed, null)
  assert.equal(st.reports.get(id1).locked, true)
  assert.equal(counters(st).per.get(b.id).overruled, 1)
  w.add(b, 'dismiss', { report: id1 }) // B tries to shield S again
  assert.equal(w.eval().reports.get(id1).dismissed, null, 'a reopened report can only be closed by the owner or an admin')
  // B removes S for spam (an inviter may remove people in their own branch): S is a confirmed spammer
  w.add(b, 'prune', { target: s.id, branch: false, spam: true, keep: [] })
  st = w.eval()
  assert.equal(isBannedIn(st, s.id), true)
  assert.equal(counters(st).per.get(s.id).confirmed, true)
  assert.equal(re.b.t, 'reopen')
})

test('an inviter\'s "not spam" counts as a false report only when staff agree; reopening takes it back', () => {
  const w = world()
  const adm = w.join(w.owner, 'Adm')
  w.add(w.owner, 'role', { target: adm.id, role: 'admin' })
  const a = w.join(w.owner, 'A')
  const s = w.join(a, 'S')
  const rep = w.join(w.owner, 'Rep')
  const ids = []
  for (let i = 0; i < 3; i++) {
    const r = w.report(rep, { target: s.id, uid: 'm' + i, reason: 'spam' })
    ids.push(recordId(r.b))
    w.add(a, 'dismiss', { report: ids[i] })
  }
  let st = w.eval()
  assert.equal(canReport(st, rep.id), true, 'three inviter dismissals alone do not silence the reporter')
  // staff agree with all three: now they are false reports (default limit 3)
  for (const id of ids) w.add(adm, 'dismiss', { report: id })
  st = w.eval()
  assert.equal(st.reports.get(ids[0]).dismissed.staff, true)
  assert.equal(st.reports.get(ids[0]).dismissed.first, a.id, 'the inviter stays on the record')
  assert.equal(canReport(st, rep.id), false)
  assert.equal(counters(st).per.get(rep.id).falseReports, 3)
  // only the owner can overturn a decision by staff
  w.add(adm, 'reopen', { report: ids[0] })
  assert.equal(w.eval().reports.get(ids[0]).dismissed.staff, true, 'an admin cannot reopen staff decisions')
  w.add(w.owner, 'reopen', { report: ids[0] })
  st = w.eval()
  assert.equal(st.reports.get(ids[0]).dismissed, null)
  assert.equal(canReport(st, rep.id), true, 'the penalty goes away with the reopened report')
  // members outside the chain can't dismiss at all
  const other = w.join(w.owner, 'Other')
  w.add(other, 'dismiss', { report: ids[0] })
  assert.equal(w.eval().reports.get(ids[0]).dismissed, null)
})

test('regular members only see their own branch; the owner and admins see everyone', () => {
  const w = world()
  const adm = w.join(w.owner, 'Adm')
  w.add(w.owner, 'role', { target: adm.id, role: 'admin' })
  const u2 = w.join(w.owner, 'User2')
  const u3 = w.join(w.owner, 'User3')
  const u4 = w.join(w.owner, 'User4')
  const u21 = w.join(u2, 'User2.1')
  const u211 = w.join(u21, 'User2.1.1')
  const st = w.eval()
  const ids = (who) => treeView(st, who.id).nodes.map((n) => n.ipk).sort()
  // owner and admin: the whole tree, with counters
  for (const staff of [w.owner, adm]) {
    const v = treeView(st, staff.id)
    assert.equal(v.nodes.length, 7)
    assert.equal(v.invitedBy, null)
    assert.ok(v.nodes.find((n) => n.ipk === u211.id).counts || staff === w.owner)
    assert.ok(v.log.some((e) => e.t === 'join' && e.by === u4.id))
  }
  assert.ok(treeView(st, adm.id).nodes.find((n) => n.ipk === u211.id).counts)
  // User4: only themselves, plus who invited them
  const v4 = treeView(st, u4.id)
  assert.deepEqual(ids(u4), [u4.id].sort())
  assert.equal(v4.invitedBy.ipk, w.owner.id)
  assert.ok(!v4.nodes.some((n) => n.ipk === u2.id || n.ipk === u3.id || n.ipk === u21.id))
  assert.ok(!v4.log.some((e) => e.by === u2.id || e.by === u21.id || e.by === u211.id))
  assert.equal(v4.nodes[0].counts, null)
  // User2: themselves and their descendants, not User3 or User4
  const v2 = treeView(st, u2.id)
  assert.deepEqual(ids(u2), [u2.id, u21.id, u211.id].sort())
  assert.equal(v2.invitedBy.ipk, w.owner.id)
  assert.ok(!v2.nodes.some((n) => n.ipk === u3.id || n.ipk === u4.id || n.ipk === w.owner.id))
  assert.ok(v2.log.some((e) => e.by === u211.id))
  assert.ok(!v2.log.some((e) => e.by === u3.id || e.by === u4.id))
  // User2.1: from here down
  const v21 = treeView(st, u21.id)
  assert.deepEqual(ids(u21), [u21.id, u211.id].sort())
  assert.equal(v21.invitedBy.ipk, u2.id)
})

// ---------------------------------------------------------------- sealed reports
function reportWorld () {
  const w = world()
  const adm = w.join(w.owner, 'Admin2')
  w.add(w.owner, 'role', { target: adm.id, role: 'admin' })
  const u2 = w.join(w.owner, 'User2')
  const u3 = w.join(w.owner, 'User3')
  const u4 = w.join(w.owner, 'User4')
  const u21 = w.join(u2, 'User2.1')
  const s = w.join(u21, 'User2.1.1')
  return { w, adm, u2, u3, u4, u21, s }
}

test('a report is sealed: the stored record names neither the reporter nor the target nor the text', () => {
  const { w, u3, s } = reportWorld()
  const rep = w.report(u3, { target: s.id, uid: 'msg-1', text: 'buy my coins', reason: 'spam' })
  const raw = JSON.stringify(rep)
  for (const secret of [u3.id, s.id, 'buy my coins', 'msg-1']) assert.ok(!raw.includes(secret), 'not in the replicated record')
  assert.notEqual(rep.b.by, u3.id, 'signed by a throwaway key')
  assert.ok(acceptRecord(rep, w.room), 'still a valid signed record')
  // changing it breaks the signature; the throwaway key can't be swapped either
  const tampered = { b: { ...rep.b, boxes: [...rep.b.boxes].reverse().concat(rep.b.boxes[0]) }, s: rep.s }
  assert.equal(acceptRecord(tampered, w.room), null)
  assert.equal(acceptRecord({ b: { ...rep.b, by: generateIdentity().id }, s: rep.s }, w.room), null)
})

test('only the judges can read a report: the reported person and unrelated members learn nothing', () => {
  const { w, adm, u2, u3, u4, u21, s } = reportWorld()
  w.report(u3, { target: s.id, uid: 'm1', text: 'buy coins', reason: 'spam' })
  const asReader = (who) => w.eval(who)
  // judges: the owner, the admin and the reported person's inviter chain
  for (const j of [w.owner, adm, u2, u21]) {
    const st = asReader(j)
    assert.equal(st.reports.size, 1, 'a judge reads the report')
    const v = treeView(st, j.id)
    assert.equal(v.reports[0].by, u3.id)
    assert.equal(v.reports[0].text, 'buy coins')
    assert.ok(v.names[u3.id], 'a judge gets the reporter\'s name even outside their branch')
    assert.ok(v.log.some((e) => e.t === 'report' && e.by === u3.id && e.target === s.id))
    assert.equal(v.alerts.length, 1)
  }
  // the reporter keeps a copy of their own report, but gets no alert about it
  const own = treeView(asReader(u3), u3.id)
  assert.equal(own.reports.length, 1)
  assert.equal(own.alerts.length, 0)
  // the reported person, an unrelated member and a device with no key see nothing at all
  for (const x of [s, u4, generateIdentity(), null]) {
    const st = x ? asReader(x) : evaluateTree(w.recs, { room: w.room })
    assert.equal(st.reports.size, 0)
    if (!x || !st.nodes.has(x.id)) continue
    const v = treeView(st, x.id)
    assert.equal(v.reports.length, 0)
    assert.equal(v.alerts.length, 0)
    assert.ok(!v.log.some((e) => e.t === 'report'))
    const json = JSON.stringify(v)
    assert.ok(!json.includes(u3.id), 'the reporter never appears in what they can see')
    assert.ok(!json.includes('buy coins'))
  }
})

test('the reported person is not a judge, even when they are an admin', () => {
  const { w, adm } = reportWorld()
  const owner2 = w.join(w.owner, 'Other')
  w.add(w.owner, 'role', { target: owner2.id, role: 'admin' })
  const st0 = w.eval()
  assert.ok(!reportJudges(st0, adm.id, owner2.id).includes(adm.id))
  assert.ok(reportJudges(st0, adm.id, owner2.id).includes(w.owner.id))
  w.report(owner2, { target: adm.id, reason: 'spam' })
  assert.equal(w.eval(adm).reports.size, 0, 'an admin does not see who reported them')
  assert.equal(w.eval(w.owner).reports.size, 1)
  assert.equal(w.eval(owner2).reports.size, 1)
})

test('false reports and rate limits still work for the judges and for the reporter', () => {
  const { w, adm, u3, s, u4, u21 } = reportWorld()
  const ids = []
  for (let i = 0; i < 3; i++) {
    const r = w.report(u3, { target: s.id, uid: 'x' + i, reason: 'spam' })
    ids.push(recordId(r.b))
  }
  w.report(u3, { target: s.id, uid: 'x0', reason: 'spam' }) // duplicate of an open report
  assert.equal(w.eval().reports.size, 3)
  for (const id of ids) w.add(adm, 'dismiss', { report: id })
  // owner, admin and the reporter's own device all see the reporter locked out
  for (const who of [w.owner, adm, u3]) assert.equal(canReport(w.eval(who), u3.id), false, 'reporting is off after 3 false reports')
  // a device that can't read them has no opinion, and dismissals there change nothing
  assert.equal(w.eval(u4).reports.size, 0)
  // the inviter of the reported person can judge it; it is their decision to make, not a stranger's
  const r2 = w.report(u4, { target: s.id, uid: 'y', reason: 'spam' })
  const id2 = recordId(r2.b)
  assert.ok(treeView(w.eval(u21), u21.id).reports.find((r) => r.id === id2).canDismiss)
  w.add(u4, 'dismiss', { report: id2 })
  assert.equal(w.eval().reports.get(id2).dismissed, null, 'the reporter is not a judge of their own report')
})

test('removals decide who is a confirmed spammer without reading any report, so every device agrees', () => {
  const { w, adm, u2, u3, u4, u21, s } = reportWorld()
  const s2 = w.join(s, 'Deep')
  const s3 = w.join(s, 'Deeper')
  w.report(u3, { target: s2.id, reason: 'spam' })
  w.report(u3, { target: s3.id, reason: 'spam' })
  // the remover saw both reports and names s2 only
  assert.equal(openReportCount(w.eval(), s2.id), 1)
  w.add(w.owner, 'prune', { target: s.id, branch: true, spam: true, keep: [], confirm: [s2.id] })
  const views = [w.owner, adm, u2, u3, u4, s].map((who) => treeView(w.eval(who), who.id))
  const confirmedBy = (v) => v.prunes.flatMap((p) => p.confirmed).sort()
  assert.deepEqual(confirmedBy(views[0]), [s.id, s2.id].sort(), 'the target and the named member are confirmed, s3 is only removed')
  // a device that can't read the reports reaches the same tree, bans and counters
  const st = w.eval(w.owner)
  const other = w.eval(u4)
  assert.deepEqual([...other.banned].sort(), [...st.banned].sort())
  assert.equal(canInvite(other, u21.id), canInvite(st, u21.id))
  assert.deepEqual([...other.nodes.values()].map((n) => [n.ipk, n.confirmed.size]).sort(), [...st.nodes.values()].map((n) => [n.ipk, n.confirmed.size]).sort())
  // someone who isn't named can't be confirmed by a removal
  assert.deepEqual(w.eval(w.owner).prunes.get(recordId(w.recs.at(-1).b)).confirmed.includes(s3.id), false)
  // a non-spam removal confirms nobody, whatever it names
  const w2 = reportWorld()
  const v2 = w2.w.join(w2.s, 'V')
  w2.w.add(w2.w.owner, 'prune', { target: w2.s.id, branch: true, spam: false, keep: [], confirm: [v2.id] })
  assert.equal([...w2.w.eval().prunes.values()][0].confirmed.length, 0)
})
