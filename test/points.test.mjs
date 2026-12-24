import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import './helpers.mjs' // cheap KDF parameters
import { generateIdentity } from '../lib/identity.mjs'
import { generateInvite, deriveInviteKeys } from '../lib/invite.mjs'
import {
  makeGenesis, makeInviteNote, makeJoin, makeRecord, evaluateTree, acceptRecord, recordId, treeView,
  canInvite, canReport, autoActions, makeReport, makeLegacyReport, reportActions, reportPanel, pointsOf,
  flagged, alertsFor, POINTS, counters, signRecord
} from '../lib/tree.mjs'

// O (owner), Adm (admin)
//   A -> B -> S          the reported member S; B and A judge levels 0 and 1, staff level 2
//   A -> B2              inside the reported branch
//   X -> Y1, Y2, Y3      peers outside the branch: Y* at B's depth, X at A's depth
//   R                    the reporter
function world () {
  const owner = generateIdentity()
  const g = makeGenesis(owner, { name: 'Points', ts: 1000 })
  const room = g.b.room
  const recs = [g]
  let t = 2000
  const tick = () => (t += 10)
  const ids = { O: owner }
  const invite = (inviter) => {
    const keys = deriveInviteKeys(generateInvite('standard').phrase)
    const note = makeInviteNote(inviter, room, keys, { ts: tick() })
    recs.push(note)
    return { note, keys }
  }
  const join = (inviter, name) => {
    const me = generateIdentity()
    const { note, keys } = invite(inviter)
    recs.push(makeJoin(me, room, note, keys, { nick: name, ts: tick() }))
    ids[name] = me
    return me
  }
  const add = (by, type, fields) => { const r = makeRecord(by, room, type, fields, tick()); recs.push(r); return r }
  const ev = (reader = owner) => evaluateTree(recs, { room, reader })
  const report = (by, target, f = {}) => {
    const r = makeReport(by, ev(by), { target: target.id, reason: 'spam', ...f }, tick())
    if (r) recs.push(r)
    return r ? recordId(r.b) : null
  }
  // a verdict as `who` would send it from their app; when they may not rule it is still
  // sent, with whatever part they have in the report (or a made-up salt)
  const rule = (who, id, v) => {
    const st = ev(who)
    const r = st.reports.get(id)
    const a = reportActions(st, who.id, r)
    const l = a.rule ? a.l : (r && r.mine ? r.mine.l : 0)
    const s = a.rule ? a.s : (r && r.mine ? r.mine.s : '0'.repeat(32))
    return add(who, 'verdict', { report: id, vd: v, l, s })
  }
  const vote = (who, id) => {
    const st = ev(who)
    const r = st.reports.get(id)
    const a = reportActions(st, who.id, r)
    return add(who, 'vote', { report: id, l: a.vote ? a.l : (r?.mine?.l ?? 0), s: a.vote ? a.s : (r?.mine?.s ?? '1'.repeat(32)) })
  }
  const appeal = (who, id) => add(who, 'appeal', { report: id })
  const pts = (who, reader = owner) => pointsOf(ev(reader), who.id)
  join(owner, 'Adm')
  add(owner, 'role', { target: ids.Adm.id, role: 'admin' })
  const A = join(owner, 'A'); const B = join(A, 'B'); join(B, 'S'); join(A, 'B2')
  const X = join(owner, 'X'); join(X, 'Y1'); join(X, 'Y2'); join(X, 'Y3')
  join(owner, 'R')
  return { owner, room, recs, ids, join, invite, add, ev, report, rule, vote, appeal, pts, tick }
}

test('points: everyone starts at 100; a report stakes 5, a confirmed one pays it back plus 5', () => {
  const w = world()
  const { R, S, B } = w.ids
  for (const k of Object.keys(w.ids)) assert.equal(w.pts(w.ids[k]), POINTS.start)
  const id = w.report(R, S)
  assert.ok(id)
  assert.equal(w.pts(R), 95)
  assert.equal(w.ev(B).reports.get(id).lvl, 0, 'starts with the closest inviter')
  w.rule(B, id, 'confirm')
  assert.equal(w.pts(R), 100, 'lower-level confirm refunds stake only (net 0)')
  assert.equal(w.ev().reports.get(id).status, 'confirmed')
  // a second "spam" from the same level changes nothing
  w.rule(B, id, 'confirm')
  assert.equal(w.pts(R), 100)
  // staff confirmation pays the +5 bonus
  w.rule(w.ids.Adm, id, 'confirm')
  assert.equal(w.pts(R), 105)
})

test('points: a dismissed report costs the stake; appeals climb one level at a time and cost 10, then 20', () => {
  const w = world()
  const { R, S, B, A, Adm } = w.ids
  const id = w.report(R, S)
  w.rule(B, id, 'dismiss')
  assert.equal(w.pts(R), 95, 'the stake is gone')
  assert.ok(treeView(w.ev(R), R.id).reports.find((r) => r.id === id).canAppeal)
  assert.ok(alertsFor(w.ev(R), R.id).some((r) => r.id === id), 'the reporter is told they can appeal')
  // A can't rule before the report reaches them
  w.rule(A, id, 'confirm')
  assert.equal(w.ev().reports.get(id).status, 'dismissed')
  w.appeal(R, id)
  let rep = w.ev().reports.get(id)
  assert.equal(w.pts(R), 85)
  assert.equal(rep.lvl, 1)
  assert.equal(rep.status, 'open')
  // B can't rule again at A's level
  w.rule(B, id, 'confirm')
  assert.equal(w.ev().reports.get(id).status, 'open')
  w.rule(A, id, 'dismiss')
  w.appeal(R, id)
  rep = w.ev().reports.get(id)
  assert.equal(w.pts(R), 65, '5 + 10 + 20 staked')
  assert.equal(rep.lvl, rep.L, 'now with the owner and admins')
  assert.equal(treeView(w.ev(R), R.id).reports.find((r) => r.id === id).appealCost, 30, 'the next appeal would cost 10 + 2 × 10')
  // the admin says "spam": the judges who protected S are overturned, the reporter gets everything back plus 5
  w.rule(Adm, id, 'confirm')
  assert.equal(w.pts(R), 105)
  assert.equal(w.pts(B), 85)
  assert.equal(w.pts(A), 85)
  assert.equal(w.ev().reports.get(id).final, true)
  // no appeal past the owner and admins, and nobody else rules on a final verdict
  w.appeal(R, id)
  w.rule(B, id, 'dismiss')
  assert.equal(w.pts(R), 105)
})

test('points: the owner can overturn an admin; a staff "not spam" takes a lower "spam" back', () => {
  const w = world()
  const { R, S, B, Adm } = w.ids
  const id = w.report(R, S)
  w.rule(B, id, 'confirm')
  assert.equal(w.pts(R), 100, 'lower-level confirm refunds stake only')
  w.rule(Adm, id, 'dismiss')
  assert.equal(w.pts(R), 95, 'the payout is reversed and the stake is lost')
  assert.equal(w.pts(B), 85, 'B confirmed and was overturned')
  w.rule(Adm, id, 'confirm')
  assert.equal(w.pts(R), 95, 'an admin cannot change a final verdict')
  w.rule(w.owner, id, 'confirm')
  assert.equal(w.pts(R), 105)
  assert.equal(w.pts(Adm), 85, 'the admin who dismissed is overturned too')
  w.rule(w.owner, id, 'dismiss')
  assert.equal(w.pts(R), 105, 'the owner\'s verdict is the last word')
})

test('points: three votes from outside the branch move a report up a level for free', () => {
  const w = world()
  const { R, S, B, B2, Y1, Y2, Y3, A } = w.ids
  const id = w.report(R, S)
  const st0 = w.ev()
  const panel = reportPanel(st0, S.id, R.id)
  assert.deepEqual(panel.levels.map((l) => l.judge), [B.id, A.id])
  assert.deepEqual(panel.levels[0].voters.sort(), [Y1.id, Y2.id, Y3.id].sort(), 'same depth as B, outside A\'s branch')
  assert.ok(!panel.levels[0].voters.includes(B2.id), 'nobody from the reported branch')
  assert.equal(w.ev(Y1).reports.get(id).mine.role, 'v')
  assert.ok(alertsFor(w.ev(Y1), Y1.id).some((r) => r.id === id))
  // someone from the branch has no part, so their vote doesn't count
  w.vote(B2, id)
  w.vote(Y1, id)
  w.vote(Y1, id) // once each
  w.vote(Y2, id)
  assert.equal(w.ev().reports.get(id).lvl, 0)
  assert.equal(w.ev().reports.get(id).votes.size, 2)
  w.vote(Y3, id)
  const rep = w.ev().reports.get(id)
  assert.equal(rep.lvl, 1, 'skipped B')
  assert.equal(rep.votes.size, 0)
  assert.equal(w.pts(R), 95, 'no appeal fee')
  // B is past; A rules
  w.rule(B, id, 'dismiss')
  assert.equal(w.ev().reports.get(id).status, 'open')
  w.rule(A, id, 'confirm')
  assert.equal(w.pts(R), 100, 'lower-level confirm refunds stake only')
  w.rule(w.ids.Adm, id, 'confirm')
  assert.equal(w.pts(R), 105)
})

test('points: votes are weighted by the voter\'s points', () => {
  const w = world()
  const { R, S, Y1, Y2, Y3, X } = w.ids
  // Y3 invited two spammers: 40 points, a vote worth 0.4
  const s1 = w.join(Y3, 'Sp1'); const s2 = w.join(Y3, 'Sp2')
  w.add(w.owner, 'prune', { target: s1.id, branch: false, spam: true, keep: [] })
  w.add(w.owner, 'prune', { target: s2.id, branch: false, spam: true, keep: [] })
  assert.equal(w.pts(Y3), 40)
  const id = w.report(R, S)
  for (const y of [Y1, Y2, Y3]) w.vote(y, id)
  const rep = w.ev().reports.get(id)
  assert.equal(rep.lvl, 0, '1 + 1 + 0.4 is not enough')
  assert.equal(treeView(w.ev(Y1), Y1.id).reports.find((r) => r.id === id).voteWeight, 2.4)
  assert.ok(X)
})

test('points: inviting confirmed spammers costs 30 each: no invites under 50, flagged under 20', () => {
  const w = world()
  const { X } = w.ids
  const sp = [0, 1, 2].map((i) => w.join(X, 'Spam' + i))
  const ps = sp.map((s) => w.add(w.owner, 'prune', { target: s.id, branch: false, spam: true, keep: [] }))
  let st = w.ev()
  assert.equal(pointsOf(st, X.id), 10)
  assert.equal(canInvite(st, X.id), false)
  assert.equal(flagged(st, X.id), true)
  assert.deepEqual(autoActions(st).filter((a) => a.target === X.id).map((a) => a.kind).sort(), ['flag', 'invite'])
  assert.equal(st.banned.has(X.id), false, 'nobody is removed automatically')
  const v = treeView(st, w.owner.id)
  assert.equal(v.nodes.find((n) => n.ipk === X.id).points, 10)
  assert.equal(v.nodes.find((n) => n.ipk === X.id).flagged, true)
  // a member sees their own points, not other people's
  const vx = treeView(st, X.id)
  assert.equal(vx.points, 10)
  const y1 = w.ids.Y1
  assert.equal(treeView(st, y1.id).nodes.find((n) => n.ipk === y1.id).points, 100)
  assert.equal(treeView(w.ev(), X.id).nodes.find((n) => n.ipk === y1.id).points, null)
  // undoing a removal gives the points back
  w.add(w.owner, 'unprune', { prune: recordId(ps[2].b) })
  w.add(w.owner, 'unprune', { prune: recordId(ps[1].b) })
  st = w.ev()
  assert.equal(pointsOf(st, X.id), 70)
  assert.equal(canInvite(st, X.id), true)
  // the owner's override still lets someone invite under 50
  w.add(w.owner, 'prune', { target: sp[1].id, branch: false, spam: true, keep: [] })
  assert.equal(canInvite(w.ev(), X.id), false)
  w.add(w.owner, 'override', { target: X.id, what: 'invite' })
  assert.equal(canInvite(w.ev(), X.id), true)
  // a removal that isn't for spam costs nothing
  const ok = w.join(X, 'Fine')
  w.add(w.owner, 'prune', { target: ok.id, branch: false, spam: false, keep: [] })
  assert.equal(w.pts(X), 40)
})

test('points: the same on every device, whoever can read the reports', () => {
  const w = world()
  const { R, S, B, A, Y1, Y2, Y3, B2 } = w.ids
  const id = w.report(R, S)
  w.rule(B, id, 'dismiss')
  w.appeal(R, id)
  w.rule(A, id, 'dismiss')
  w.report(Y1, B2)
  for (const y of [Y2, Y3]) w.vote(y, id)
  const all = (reader) => [...w.ev(reader).nodes.values()].map((n) => [n.ipk, n.points]).sort()
  const ref = all(w.owner)
  for (const reader of Object.values(w.ids)) assert.deepEqual(all(reader), ref)
  assert.deepEqual(all(null), ref, 'even a device with no key')
  // the reported person can't read it and the log shows them nothing about it
  const vs = treeView(w.ev(S), S.id)
  assert.equal(vs.reports.length, 0)
  assert.ok(!vs.log.some((e) => ['report', 'verdict', 'appeal', 'vote'].includes(e.t)))
  assert.ok(!JSON.stringify({ ...vs, ownerInvited: [] }).includes(R.id), 'only the open list of the owner\'s invitees names them')
})

test('points: the record names the reporter but seals who was reported and why', () => {
  const w = world()
  const { R, S, B } = w.ids
  const r = makeReport(R, w.ev(R), { target: S.id, uid: 'msg-1', text: 'buy my coins', reason: 'spam' }, w.tick())
  assert.equal(r.b.by, R.id, 'signed by the reporter, so every device can move their points')
  const raw = JSON.stringify(r)
  for (const secret of [S.id, B.id, 'buy my coins', 'msg-1']) assert.ok(!raw.includes(secret))
  assert.ok(acceptRecord(r, w.room))
  assert.equal(acceptRecord({ b: { ...r.b, jl: [...r.b.jl].reverse() }, s: r.s }, w.room), null, 'the judge list is signed')
  assert.equal(r.b.jl.length, 2)
  assert.equal(r.b.vl[0].length, 3)
  // a forged verdict with a made-up salt is ignored
  w.recs.push(r)
  const id = recordId(r.b)
  w.add(B, 'verdict', { report: id, vd: 'confirm', l: 0, s: 'ab'.repeat(16) })
  assert.equal(w.ev().reports.get(id).status, 'open')
  // the reporter can't judge or report themselves, and can't report the owner
  assert.equal(makeReport(R, w.ev(R), { target: R.id }), null)
  assert.equal(makeReport(R, w.ev(R), { target: w.owner.id }), null)
})

test('points: at most 5 waiting reports, and no reports under the 5-point stake', () => {
  const w = world()
  const { R, S, Y1, Y2, Y3, B2, X } = w.ids
  for (const t of [S, Y1, Y2, Y3, B2]) w.report(R, t)
  assert.equal(w.pts(R), 75)
  w.report(R, X)
  assert.equal(w.pts(R), 75, 'the 6th waiting report is refused')
  assert.equal([...w.ev().reports.values()].filter((r) => r.by === R.id).length, 5)
  // a member with under 5 points can't report (4 spammers: 100 - 120 < 5)
  const sp = [0, 1, 2, 3].map((i) => w.join(X, 'Sp' + i))
  for (const s of sp) w.add(w.owner, 'prune', { target: s.id, branch: false, spam: true, keep: [] })
  assert.equal(canReport(w.ev(), X.id), false)
  const n = w.ev().reports.size
  w.report(X, Y1)
  assert.equal(w.ev().reports.size, n)
  w.add(w.owner, 'override', { target: X.id, what: 'report' })
  assert.equal(canReport(w.ev(), X.id), true)
})

test('points: a report by someone in the chain skips them; staff judge when there is no chain', () => {
  const w = world()
  const { A, S, B, Y1, X } = w.ids
  const id = w.report(B, S) // S's own inviter reports them
  const rep = w.ev().reports.get(id)
  assert.equal(rep.L, 1, 'only A judges below the staff')
  assert.equal(w.ev(B).reports.get(id).mine.role, 'r')
  w.rule(B, id, 'confirm')
  assert.equal(w.ev().reports.get(id).status, 'open', 'not their own report')
  w.rule(A, id, 'confirm')
  assert.equal(w.ev().reports.get(id).status, 'confirmed')
  // X was invited by the owner: straight to the owner and admins
  const id2 = w.report(Y1, X)
  assert.equal(w.ev().reports.get(id2).L, 0)
  w.rule(w.ids.Adm, id2, 'dismiss')
  assert.equal(w.ev().reports.get(id2).final, true)
  w.appeal(Y1, id2)
  assert.equal(w.pts(Y1), 95)
})

test('points: reports from 0.4.0 still read, but move no points', () => {
  const w = world()
  const { R, S, B } = w.ids
  const r = makeLegacyReport(R, w.ev(), { target: S.id, reason: 'spam' }, w.tick())
  w.recs.push(r)
  const id = recordId(r.b)
  const st = w.ev()
  assert.equal(st.reports.get(id).legacy, true)
  assert.equal(st.reports.get(id).target, S.id)
  w.add(B, 'dismiss', { report: id })
  assert.equal(w.ev().reports.get(id).dismissed.by, B.id)
  assert.equal(w.pts(R), 100)
})

test('points: a report with many readers still fits in one wire message, and records are sent in size-limited batches', async () => {
  const { MAX_LINE_BYTES } = await import('../lib/protocol.mjs')
  const w = world()
  // a wide room: 40 peers next to B, so the report has the most boxes it can carry
  for (let i = 0; i < 40; i++) w.join(w.ids.X, 'P' + i)
  const r = makeReport(w.ids.R, w.ev(w.ids.R), { target: w.ids.S.id, text: '💸'.repeat(200), reason: 'spam '.repeat(24) }, w.tick())
  assert.ok(r)
  assert.ok(r.b.boxes.length <= 48)
  assert.ok(acceptRecord(r, w.room))
  assert.ok(Buffer.byteLength(JSON.stringify(r)) < MAX_LINE_BYTES * 0.6, 'one report is well under a line')
  const room = readFileSync(new URL('../lib/room.mjs', import.meta.url), 'utf8')
  assert.match(room, /size \+ n > budget/, 'record batches are split by size, not only by count')
})

test('points UI: points, verdict / vote / appeal buttons and the rules in words', () => {
  const ui = readFileSync(new URL('../renderer/tree-ui.js', import.meta.url), 'utf8')
  const html = readFileSync(new URL('../renderer/index.html', import.meta.url), 'utf8')
  for (const cmd of ['tree-verdict', 'tree-vote', 'tree-appeal']) assert.ok(ui.includes(`cmd: '${cmd}'`), cmd)
  assert.match(ui, /You have \$\{v\.points\} trust point/)
  assert.match(ui, /function pointsRules/)
  assert.match(ui, /Appeal \(\$\{r\.appealCost\} points\)/)
  assert.ok(html.includes('id="pol-points"'))
  assert.ok(!html.includes('id="pol-revoke"'), 'the fixed 2 / 5 limits are gone')
  assert.ok(!/id="tv-st-rules"[^>]*hidden|class="tv-st hidden" data-sub="rules"/.test(html), 'everyone can read the rules')
})

test('owner: never scored, from any source, and shown as the owner with no number', () => {
  const w = world()
  const { O, A, Adm, R, S, B } = w.ids
  // the owner invites a spammer and removes them: the owner keeps every point
  const sp = w.join(O, 'Spam1')
  const sp2 = w.join(O, 'Spam2')
  w.add(O, 'prune', { target: sp.id, branch: false, spam: true, keep: [] })
  w.add(O, 'prune', { target: sp2.id, branch: false, spam: true, keep: [] })
  assert.equal(w.pts(O), 100)
  assert.equal(canInvite(w.ev(), O.id), true)
  // an admin who does the same is still scored
  const sp3 = w.join(Adm, 'Spam3')
  w.add(Adm, 'prune', { target: sp3.id, branch: false, spam: true, keep: [] })
  assert.equal(w.pts(Adm), 70)
  // the owner reports: no stake; a lower "spam" overturned by the owner costs nobody on their side
  const id = w.report(O, S)
  assert.ok(id)
  assert.equal(w.pts(O), 100, 'no stake for the owner')
  w.rule(B, id, 'dismiss')
  w.rule(A, id, 'dismiss') // not A's level yet: ignored
  w.appeal(O, id)
  assert.equal(w.pts(O), 100, 'no appeal fee for the owner')
  w.rule(Adm, id, 'confirm')
  assert.equal(w.pts(O), 100, 'no payout either: the owner is not scored at all')
  w.rule(Adm, id, 'dismiss') // final
  assert.equal(w.pts(O), 100)
  assert.ok(w.ev().ledger.every((e) => e.ipk !== O.id), 'nothing in the ledger for the owner')
  // an admin's final verdict overturned by the owner: the owner is never the one who pays
  const r2 = w.report(R, S)
  w.rule(w.owner, r2, 'confirm')
  w.rule(w.owner, r2, 'dismiss')
  assert.equal(w.pts(O), 100)
  // what the owner's own device and others show: no number
  for (const reader of [O, Adm, R]) {
    const v = treeView(w.ev(reader), reader.id)
    assert.equal(v.nodes.find((n) => n.ipk === O.id)?.points ?? null, null)
  }
  const mine = treeView(w.ev(O), O.id)
  assert.equal(mine.points, null)
  assert.equal(mine.ownerExempt, true)
  assert.equal(counters(w.ev()).per.get(O.id).points, null)
  assert.deepEqual(autoActions(w.ev()).filter((a) => a.target === O.id), [])
})

test('owner invited: every member can see who the owner invited directly', () => {
  const w = world()
  const { O, A, X, R, Y1, B } = w.ids
  w.add(O, 'prune', { target: w.ids.Y3.id, branch: false, spam: false, keep: [] })
  const invitedByOwner = [w.ids.Adm.id, A.id, X.id, R.id].sort()
  for (const who of [Y1, B, R, A]) {
    const v = treeView(w.ev(who), who.id)
    assert.deepEqual(v.ownerInvited.map((x) => x.ipk).sort(), invitedByOwner, 'the same list for everyone, not only for staff')
    assert.ok(v.ownerInvited.every((x) => typeof x.nick === 'string'))
  }
  // the mark on a person's own row
  const vr = treeView(w.ev(R), R.id)
  assert.equal(vr.nodes.find((n) => n.ipk === R.id).byOwner, true)
  const vy = treeView(w.ev(Y1), Y1.id)
  assert.equal(vy.nodes.find((n) => n.ipk === Y1.id).byOwner, false)
  // people who came over from an old room are not "invited"
  w.add(O, 'adopt', { target: generateIdentity().id, nick: 'Old' })
  assert.equal(treeView(w.ev(R), R.id).ownerInvited.length, 4)
})

test('rules: only the owner changes the report settings, within bounds, from that point on', () => {
  const w = world()
  const { O, A, R, S, B, Adm, X } = w.ids
  const rules = () => ({ ...w.ev().rules, quota: w.ev().policy.quota })
  const all = { stake: 5, bonus: 5, appeal: 10, appealStep: 10, overturned: 15, spammerInvited: 30, noInvites: 50, flag: 20, minReport: 5, voters: 5, votesToSkip: 3, openReports: 5, adminInvites: 0, quota: 10 }
  assert.deepEqual(rules(), all, 'defaults')
  // before the change a report stakes 5
  const id1 = w.report(R, S)
  assert.equal(w.pts(R), 95)
  // an admin can't change them; out-of-range values make the record invalid everywhere
  w.add(Adm, 'rules', { ...all, stake: 20 })
  assert.equal(rules().stake, 5)
  assert.equal(acceptRecord(makeRecord(O, w.room, 'rules', { ...all, stake: 51 }, 5), w.room), null)
  assert.equal(acceptRecord(makeRecord(O, w.room, 'rules', { ...all, votesToSkip: 0 }, 5), w.room), null)
  assert.equal(acceptRecord(makeRecord(O, w.room, 'rules', { ...all, voters: 11 }, 5), w.room), null)
  assert.equal(acceptRecord(makeRecord(O, w.room, 'rules', { ...all, flag: 'x' }, 5), w.room), null)
  assert.equal(acceptRecord(makeRecord(O, w.room, 'rules', { ...all, extra: 1 }, 5), w.room), null, 'unknown fields break the record')
  // the owner raises the stake and the bonus, and changes the appeal cost
  w.add(O, 'rules', { ...all, stake: 10, bonus: 20, appeal: 4, appealStep: 3 })
  assert.equal(rules().stake, 10)
  assert.equal(w.pts(R), 95, 'points from before the change stay')
  // the report from before keeps the stake it was filed with; staff confirming it pays that stake and the new bonus
  w.rule(Adm, id1, 'confirm')
  assert.equal(w.pts(R), 95 + 5 + 20)
  // a new report stakes 10
  const id2 = w.report(R, w.ids.Y1)
  assert.equal(w.pts(R), 120 - 10)
  // appeals cost 4, then 7
  const st = w.ev(R)
  assert.equal(treeView(st, R.id).rules.appeal, 4)
  w.rule(w.ids.X, id2, 'dismiss') // Y1's inviter
  w.appeal(R, id2)
  assert.equal(w.pts(R), 110 - 4)
  assert.equal(w.ev().reports.get(id2).lvl, 1)
  // the same on every device, and the same for a device that can't read the reports
  for (const reader of [O, A, Adm, null]) assert.deepEqual(w.ev(reader).rules, w.ev().rules)
  const ref = [...w.ev().nodes.values()].map((n) => [n.ipk, n.points]).sort()
  assert.deepEqual([...w.ev(null).nodes.values()].map((n) => [n.ipk, n.points]).sort(), ref)
  // reset: a record with the defaults
  w.add(O, 'rules', all)
  assert.deepEqual(rules(), all)
  assert.ok(X)
})

test('rules: thresholds, penalties and limits follow the owner\'s settings', () => {
  const w = world()
  const { O, X, R, S, Y1, Y2, Y3 } = w.ids
  const all = { stake: 5, bonus: 5, appeal: 10, appealStep: 10, overturned: 15, spammerInvited: 30, noInvites: 50, flag: 20, minReport: 5, voters: 5, votesToSkip: 3, openReports: 5, adminInvites: 0, quota: 10 }
  // a penalty that is smaller than the default; an undo gives back what was taken then
  w.add(O, 'rules', { ...all, spammerInvited: 10, noInvites: 95 })
  const sp = w.join(X, 'Sp')
  const p = w.add(O, 'prune', { target: sp.id, branch: false, spam: true, keep: [] })
  assert.equal(w.pts(X), 90)
  assert.equal(canInvite(w.ev(), X.id), false, 'under the new line of 95')
  w.add(O, 'rules', { ...all, spammerInvited: 40 })
  w.add(O, 'unprune', { prune: recordId(p.b) })
  assert.equal(w.pts(X), 100, 'the 10 that were taken come back, not 40')
  assert.equal(canInvite(w.ev(), X.id), true, 'and the line is back to 50')
  // the minimum points to report (never under the stake)
  w.add(O, 'rules', { ...all, minReport: 98, stake: 1 })
  const id0 = w.report(R, S)
  assert.ok(id0)
  assert.equal(canReport(w.ev(), R.id), true)
  w.add(O, 'rules', { ...all, minReport: 100, stake: 1 })
  assert.equal(canReport(w.ev(), R.id), false, 'R has 99')
  w.report(R, Y1)
  assert.equal(w.ev().reports.size, 1)
  // the owner's own reports are not limited
  assert.equal(canReport(w.ev(), O.id), true)
  // max open reports
  w.add(O, 'rules', { ...all, openReports: 1 })
  assert.equal(canReport(w.ev(), R.id), true)
  w.report(w.ids.Adm, Y1)
  w.report(w.ids.Adm, Y2)
  assert.equal([...w.ev().reports.values()].filter((r) => r.by === w.ids.Adm.id).length, 1, 'one waiting report each')
  // votes needed to skip, and voters per level
  w.add(O, 'rules', { ...all, votesToSkip: 1, voters: 2 })
  const r = makeReport(Y3, w.ev(Y3), { target: S.id }, w.tick())
  assert.ok(r.b.vl.every((l) => l.length <= 2), 'at most 2 voters named per level')
  // a (properly signed) report that names more voters than the room allows is ignored everywhere
  const { v: _v, by: _by, ...rest } = r.b
  const loud = signRecord(Y3, { ...rest, ts: w.tick(), vl: [[...rest.vl[0], ...['aa', 'bb', 'cc'].map((x) => x.repeat(32))], ...rest.vl.slice(1)] })
  w.recs.push(loud)
  assert.equal(w.ev().reports.has(recordId(loud.b)), false)
  w.recs.push(r)
  const id = recordId(r.b)
  const v = [Y1, Y2].find((y) => reportActions(w.ev(y), y.id, w.ev(y).reports.get(id)).vote)
  if (v) {
    w.vote(v, id)
    assert.equal(w.ev().reports.get(id).lvl, 1, 'one full vote is enough now')
  }
})

test('rules: the report settings reach the app, with a reset and read-only inputs for members', () => {
  const ui = readFileSync(new URL('../renderer/tree-ui.js', import.meta.url), 'utf8')
  const app = readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8')
  const room = readFileSync(new URL('../lib/room.mjs', import.meta.url), 'utf8')
  assert.match(app, /cmd: 'tree-rules'/)
  assert.match(app, /reset: true/)
  assert.match(room, /case 'tree-rules'/)
  assert.match(ui, /RULE_FIELDS/)
  assert.match(ui, /inp\.disabled = !owner/)
  assert.match(ui, /Invited by owner/)
  assert.ok(readFileSync(new URL('../renderer/index.html', import.meta.url), 'utf8').includes('id="pol-reset"'))
  assert.ok(!readFileSync(new URL('../renderer/index.html', import.meta.url), 'utf8').includes('id="pol-quota"'))
})

// ---- invite counts and top-ups
const invitesOf = (w, who) => treeView(w.ev(who), who.id).invitesLeft

test('invites: the count is only the invites a member made themselves, not their branch', () => {
  const w = world()
  const { A, B, S } = w.ids // A -> B -> S
  const before = [A, B].map((x) => invitesOf(w, x))
  // S invites someone, and B invites two more: A's count does not move
  w.join(S, 'Deep1')
  w.join(B, 'Under1'); w.join(B, 'Under2')
  assert.equal(invitesOf(w, A), before[0], 'what the branch under A did does not use A\'s invites')
  assert.equal(invitesOf(w, B), before[1] - 2)
  // an invite that is never used, or is cancelled, still counts (it was made)
  const k = w.invite(A)
  w.add(A, 'cancel', { inv: recordId(k.note.b) })
  assert.equal(invitesOf(w, A), before[0] - 1)
  assert.equal(treeView(w.ev(), w.ids.O.id).nodes.find((n) => n.ipk === A.id).invitesMade, 3, 'A made 3: B, Under-of-A (B2) and the cancelled one')
})

test('invites: the owner gives more invites or resets them; every device agrees', () => {
  const w = world()
  const { O, A, Adm } = w.ids
  const left = () => invitesOf(w, A)
  // A makes every invite they have
  while (left() > 0) w.invite(A)
  assert.equal(left(), 0)
  const notesBefore = w.ev().notes.size
  w.invite(A)
  assert.equal(w.ev().notes.size, notesBefore, 'refused at 0')
  // the owner gives 3 more
  w.add(O, 'invgive', { target: A.id, n: 3 })
  assert.equal(left(), 3)
  assert.equal(treeView(w.ev(), O.id).nodes.find((n) => n.ipk === A.id).extraInvites, 3)
  w.invite(A)
  assert.equal(left(), 2)
  // a member can't give themselves, and an admin can't while the setting is off
  w.add(A, 'invgive', { target: A.id, n: 50 })
  w.add(Adm, 'invgive', { target: A.id, n: 50 })
  assert.equal(left(), 2)
  // reset: back to the full quota, extras dropped
  w.add(O, 'invreset', { target: A.id })
  assert.equal(left(), 10)
  assert.equal(treeView(w.ev(), O.id).nodes.find((n) => n.ipk === A.id).extraInvites, 0)
  // the same on every device
  const ref = invitesOf(w, A)
  for (const reader of [O, Adm, A, null]) assert.equal(w.ev(reader).nodes.get(A.id).invitesMade, 0)
  assert.equal(ref, 10)
  // bounds: 0 and more than 100 are invalid records, and the owner can't be a target
  assert.equal(acceptRecord(makeRecord(O, w.room, 'invgive', { target: A.id, n: 0 }, 5), w.room), null)
  assert.equal(acceptRecord(makeRecord(O, w.room, 'invgive', { target: A.id, n: 101 }, 5), w.room), null)
  w.add(Adm, 'invgive', { target: O.id, n: 5 })
  w.add(O, 'invgive', { target: O.id, n: 5 })
  assert.equal(invitesOf(w, O), -1, 'the owner has no limit anyway')
})

test('invites: admins can give or reset only when the owner allows it, never for themselves or the owner', () => {
  const w = world()
  const { O, A, Adm, R } = w.ids
  const all = { stake: 5, bonus: 5, appeal: 10, appealStep: 10, overturned: 15, spammerInvited: 30, noInvites: 50, flag: 20, minReport: 5, voters: 5, votesToSkip: 3, openReports: 5, adminInvites: 0, quota: 10 }
  assert.equal(w.ev().rules.adminInvites, 0, 'off by default')
  assert.equal(treeView(w.ev(Adm), Adm.id).nodes.find((n) => n.ipk === A.id).canGrantInvites, false)
  assert.equal(treeView(w.ev(O), O.id).nodes.find((n) => n.ipk === A.id).canGrantInvites, true)
  const base = invitesOf(w, A)
  w.add(Adm, 'invgive', { target: A.id, n: 5 })
  assert.equal(invitesOf(w, A), base)
  // the owner turns it on
  w.add(O, 'rules', { ...all, adminInvites: 1 })
  assert.equal(treeView(w.ev(Adm), Adm.id).nodes.find((n) => n.ipk === A.id).canGrantInvites, true)
  w.add(Adm, 'invgive', { target: A.id, n: 5 })
  assert.equal(invitesOf(w, A), base + 5)
  w.invite(A)
  w.add(Adm, 'invreset', { target: A.id })
  assert.equal(invitesOf(w, A), 10, 'a reset is the full quota again')
  // never themselves, never the owner; a plain member never
  const me = treeView(w.ev(Adm), Adm.id).nodes
  assert.equal(me.find((n) => n.ipk === Adm.id).canGrantInvites, false)
  assert.equal(me.find((n) => n.ipk === O.id).canGrantInvites, false)
  w.add(Adm, 'invgive', { target: Adm.id, n: 5 })
  w.add(R, 'invgive', { target: A.id, n: 5 })
  assert.equal(invitesOf(w, A), 10)
  // turned off again: the actions stop from that point
  w.add(O, 'rules', all)
  w.add(Adm, 'invgive', { target: A.id, n: 5 })
  assert.equal(invitesOf(w, A), 10)
  assert.equal(acceptRecord(makeRecord(O, w.room, 'rules', { ...all, adminInvites: 2 }, 5), w.room), null)
})

test('invites UI: Give more invites, Reset invites and the admin setting', () => {
  const ui = readFileSync(new URL('../renderer/tree-ui.js', import.meta.url), 'utf8')
  const room = readFileSync(new URL('../lib/room.mjs', import.meta.url), 'utf8')
  assert.match(ui, /Give more invites \(\+/)
  assert.match(ui, /Reset invites/)
  assert.match(ui, /Admins can give more invites/)
  assert.match(ui, /Invites created by them/)
  assert.match(room, /case 'tree-invites-give'/)
  assert.match(room, /case 'tree-invites-reset'/)
})


// ---- #16: stopping trust-points farming and framing on sealed reports (Option A)
test('security #16: colluders cannot farm trust points with hidden reports; owner sees and can dismiss malformed reports', async () => {
  const { default: crypto } = await import('hypercore-crypto')
  const { default: b4a } = await import('b4a')
  const hashOf = (domain, n, ipk, salt) => b4a.toString(crypto.hash(b4a.from(domain + '|' + n + '|' + ipk + '|' + salt)), 'hex')
  const rand = (n) => b4a.toString(crypto.randomBytes(n), 'hex')
  const w = world()
  const { O, A, B } = w.ids
  // A and B collude: A files a report with sl: [] (hidden from staff) and jl: [H(B)], with a dummy box
  const n1 = rand(16), sB = rand(16)
  const fakeRep = makeRecord(A, w.room, 'report', {
    n: n1, c: Buffer.from('x'.repeat(48)).toString('base64'),
    sl: [], jl: [hashOf('pearup/v4/judge', n1, B.id, sB)], vl: [[]],
    boxes: [Buffer.from('y'.repeat(64)).toString('base64')]
  }, w.tick())
  const rid = recordId(fakeRep.b)
  w.recs.push(fakeRep, makeRecord(B, w.room, 'verdict', { report: rid, vd: 'confirm', l: 0, s: sB }, w.tick()))
  // Lower-level confirm gives net 0 (stake refunded, NO +5 bonus)
  assert.equal(w.pts(A), 100, 'colluders cannot farm net positive points')
  // Even with sl: [] and no readable box, the owner sees the malformed report and can dismiss it to burn A stake
  const ownerView = treeView(w.ev(O), O.id)
  const rView = ownerView.reports.find((r) => r.id === rid)
  assert.ok(rView, 'owner sees the hidden report')
  assert.equal(rView.unreadable, true)
  assert.equal(rView.canRule, true)
  const act = reportActions(w.ev(O), O.id, w.ev(O).reports.get(rid))
  assert.equal(act.rule, true)
  w.recs.push(makeRecord(O, w.room, 'verdict', { report: rid, vd: 'dismiss', l: act.l, s: act.s }, w.tick()))
  assert.equal(w.pts(A), 95, 'owner dismissed the malformed report and burned A stake')
  assert.equal(w.pts(B), 85, 'colluder B who confirmed the bogus report lost overturned points')
})

test('security #16: colluders cannot frame an honest member by placing them in jl[0] and overturning them', async () => {
  const { default: crypto } = await import('hypercore-crypto')
  const { default: b4a } = await import('b4a')
  const hashOf = (domain, n, ipk, salt) => b4a.toString(crypto.hash(b4a.from(domain + '|' + n + '|' + ipk + '|' + salt)), 'hex')
  const rand = (n) => b4a.toString(crypto.randomBytes(n), 'hex')
  const w = world()
  const { O, A, B, Y1 } = w.ids // Y1 never invited S
  const n2 = rand(16), sV = rand(16), sB2 = rand(16)
  const frameRep = makeRecord(A, w.room, 'report', {
    n: n2, c: Buffer.from('x'.repeat(48)).toString('base64'),
    sl: [], jl: [hashOf('pearup/v4/judge', n2, Y1.id, sV), hashOf('pearup/v4/judge', n2, B.id, sB2)], vl: [[], []],
    boxes: [Buffer.from('y'.repeat(64)).toString('base64')]
  }, w.tick())
  const rid = recordId(frameRep.b)
  w.recs.push(
    frameRep,
    makeRecord(Y1, w.room, 'verdict', { report: rid, vd: 'dismiss', l: 0, s: sV }, w.tick()),
    makeRecord(A, w.room, 'appeal', { report: rid }, w.tick()),
    makeRecord(B, w.room, 'verdict', { report: rid, vd: 'confirm', l: 1, s: sB2 }, w.tick())
  )
  assert.equal(w.pts(Y1), 100, 'honest Y1 did NOT lose -15 from colluder B lower-level confirm')
  assert.equal(w.pts(A), 100, 'A got stakes back only, no +5 bonus')
})

test('security #16: staff UI flags bogus judges who are not in the target inviter chain', async () => {
  const { default: crypto } = await import('hypercore-crypto')
  const { default: b4a } = await import('b4a')
  const { default: sodium } = await import('sodium-universal')
  const hashOf = (domain, n, ipk, salt) => b4a.toString(crypto.hash(b4a.from(domain + '|' + n + '|' + ipk + '|' + salt)), 'hex')
  const rand = (n) => b4a.toString(crypto.randomBytes(n), 'hex')
  const w = world()
  const { O, A, S, Y1 } = w.ids // Y1 is NOT in S's inviter chain (B -> A -> O)
  const n = rand(16), sV = rand(16), sO = rand(16)
  const k = crypto.randomBytes(32)
  const nonce = crypto.randomBytes(sodium.crypto_secretbox_NONCEBYTES)
  const content = b4a.from(JSON.stringify({ t: S.id, u: '', x: 'hi', w: 'spam' }))
  const sealed = b4a.allocUnsafe(content.length + sodium.crypto_secretbox_MACBYTES)
  sodium.crypto_secretbox_easy(sealed, content, nonce, k)
  const pkO = b4a.allocUnsafe(sodium.crypto_box_PUBLICKEYBYTES)
  sodium.crypto_sign_ed25519_pk_to_curve25519(pkO, b4a.from(O.id, 'hex'))
  const innerO = b4a.from(JSON.stringify({ k: b4a.toString(k, 'hex'), r: 's', l: 0, s: sO }))
  const boxO = b4a.allocUnsafe(innerO.length + sodium.crypto_box_SEALBYTES)
  sodium.crypto_box_seal(boxO, innerO, pkO)
  const rep = makeRecord(A, w.room, 'report', {
    n, c: b4a.toString(b4a.concat([nonce, sealed]), 'base64'),
    sl: [hashOf('pearup/v4/judge', n, O.id, sO)],
    jl: [hashOf('pearup/v4/judge', n, Y1.id, sV)],
    vl: [[]],
    boxes: [b4a.toString(boxO, 'base64')]
  }, w.tick())
  const rid = recordId(rep.b)
  w.recs.push(rep, makeRecord(Y1, w.room, 'verdict', { report: rid, vd: 'dismiss', l: 0, s: sV }, w.tick()))
  const rv = treeView(w.ev(O), O.id).reports.find((r) => r.id === rid)
  assert.deepEqual(rv.bogusJudges, [Y1.id], 'owner is warned that Y1 did not invite S')
})

test('security #16: old v4 reports in existing logs keep their v4 scoring so nobody points jump', async () => {
  const { default: crypto } = await import('hypercore-crypto')
  const { default: b4a } = await import('b4a')
  const hashOf = (domain, n, ipk, salt) => b4a.toString(crypto.hash(b4a.from(domain + '|' + n + '|' + ipk + '|' + salt)), 'hex')
  const rand = (n) => b4a.toString(crypto.randomBytes(n), 'hex')
  const w = world()
  const { O, R, B } = w.ids
  // Simulate an existing v4 room by replacing genesis with its v: 4 equivalent
  const g5 = w.recs[0]
  w.recs[0] = makeRecord(O, w.room, 'genesis', { v: 4, nonce: g5.b.nonce, nick: g5.b.nick }, g5.b.ts)
  const n = rand(16), sB = rand(16)
  const v4Rep = makeRecord(R, w.room, 'report', {
    v: 4, n, c: Buffer.from('x'.repeat(48)).toString('base64'),
    sl: [], jl: [hashOf('pearup/v4/judge', n, B.id, sB)], vl: [[]],
    boxes: [Buffer.from('y'.repeat(64)).toString('base64')]
  }, w.tick())
  const rid = recordId(v4Rep.b)
  w.recs.push(v4Rep, makeRecord(B, w.room, 'verdict', { v: 4, report: rid, vd: 'confirm', l: 0, s: sB }, w.tick()))
  assert.equal(w.pts(R), 105, 'historical v4 report keeps its original v4 +5 bonus')
})
