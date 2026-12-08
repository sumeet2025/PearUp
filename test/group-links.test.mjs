import test from 'node:test'
import assert from 'node:assert/strict'
import './helpers.mjs' // cheap KDF parameters
import { generateIdentity } from '../lib/identity.mjs'
import { generateInvite, deriveInviteKeys, inviteLink, ticketFromLink } from '../lib/invite.mjs'
import {
  makeGenesis, makeInviteNote, makeJoin, makeRecord, evaluateTree, acceptRecord, cleanRecord,
  recordId, counters, activeNotes, treeView, makeReport, GROUP_TTL
} from '../lib/tree.mjs'

const DAY = 24 * 3600e3

// An owner, a room and helpers for group links (all times are fixed so expiry is exact).
function world () {
  const owner = generateIdentity()
  const g = makeGenesis(owner, { name: 'Test', ts: 1000 })
  const room = g.b.room
  const recs = [g]
  let t = 2000
  const tick = () => (t += 10)
  const ev = (reader = owner) => evaluateTree(recs, { room, reader })
  const add = (by, type, fields, ts) => { const r = makeRecord(by, room, type, fields, ts ?? tick()); recs.push(r); return r }
  function group (by, limit, opts = {}) {
    const keys = deriveInviteKeys(generateInvite(opts.mode || 'standard').phrase)
    const note = makeInviteNote(by, room, keys, { ts: opts.ts ?? tick(), group: limit, ttl: opts.ttl })
    if (!opts.dontStore) recs.push(note)
    return { note, keys, id: recordId(note.b) }
  }
  function joinVia (g, name, opts = {}) {
    const me = generateIdentity()
    const j = makeJoin(me, room, g.note, g.keys, { nick: name, ts: opts.ts ?? tick() })
    recs.push(j)
    me.nick = name
    return me
  }
  function admin (name) {
    const a = generateIdentity()
    const keys = deriveInviteKeys(generateInvite().phrase)
    const note = makeInviteNote(owner, room, keys, { ts: tick() })
    recs.push(note, makeJoin(a, room, note, keys, { nick: name, ts: tick() }))
    add(owner, 'role', { target: a.id, role: 'admin' })
    return a
  }
  function member (name) {
    const a = generateIdentity()
    const keys = deriveInviteKeys(generateInvite().phrase)
    const note = makeInviteNote(owner, room, keys, { ts: tick() })
    recs.push(note, makeJoin(a, room, note, keys, { nick: name, ts: tick() }))
    return a
  }
  return { owner, room, recs, ev, add, group, joinVia, admin, member, tick }
}

test('the owner creates a group link: its joiners all go under the creator and the log says which link', () => {
  const w = world()
  const g = w.group(w.owner, 10)
  assert.equal(g.note.b.grp, 10)
  assert.ok(activeNotes(w.ev(), 3000).some((n) => n.id === g.id), 'the link is served while open')
  const a = w.joinVia(g, 'A')
  const b = w.joinVia(g, 'B')
  const c = w.joinVia(g, 'C')
  const st = w.ev()
  for (const m of [a, b, c]) {
    assert.equal(st.nodes.get(m.id).parent, w.owner.id, 'everyone is under the creator')
    assert.equal(st.nodes.get(m.id).inv, g.id)
  }
  const note = st.notes.get(g.id)
  assert.deepEqual(note.uses, [a.id, b.id, c.id])
  assert.equal(note.used, null, 'a group link is never "used up" by one person')
  const v = treeView(st, w.owner.id, 3000)
  const row = v.invites.find((i) => i.id === g.id)
  assert.equal(row.group, true)
  assert.equal(row.limit, 10)
  assert.equal(row.status, 'open')
  assert.deepEqual(row.uses, [a.id, b.id, c.id])
  assert.equal(row.canRevoke, true)
  const joins = v.log.filter((e) => e.t === 'join')
  assert.equal(joins.length, 3)
  for (const e of joins) assert.deepEqual(e.group, { id: g.id, by: w.owner.id, limit: 10 }, 'the log records which group link was used')
  assert.deepEqual(v.log.find((e) => e.t === 'invite').group, { limit: 10 })
})

test('a group link stops at its limit, the same on every device and in any order', () => {
  const w = world()
  const g = w.group(w.owner, 3)
  const ms = ['A', 'B', 'C', 'D', 'E'].map((n) => w.joinVia(g, n))
  const st = w.ev()
  const inside = ms.filter((m) => st.nodes.has(m.id)).map((m) => m.nick)
  assert.deepEqual(inside, ['A', 'B', 'C'], 'the first three valid joins in log order get in')
  assert.equal(st.notes.get(g.id).uses.length, 3)
  assert.equal(treeView(st, w.owner.id, 3000).invites.find((i) => i.id === g.id).status, 'full')
  assert.ok(!activeNotes(st, 3000).some((n) => n.id === g.id), 'a full link is no longer served')
  // arrival order of the records does not matter
  const st2 = evaluateTree([...w.recs].reverse(), { room: w.room })
  assert.deepEqual([...st2.notes.get(g.id).uses], [...st.notes.get(g.id).uses])
  // a pruned member still counts as a use
  const prune = makeRecord(w.owner, w.room, 'prune', { target: ms[0].id, branch: false, spam: false, keep: [] }, w.tick())
  w.recs.push(prune)
  const g2 = w.ev().notes.get(g.id)
  assert.equal(g2.uses.length, 3)
  const late = w.joinVia(g, 'F')
  assert.ok(!w.ev().nodes.has(late.id), 'removing someone does not free a place')
})

test('a group link with no limit keeps taking people', () => {
  const w = world()
  const g = w.group(w.owner, 0)
  const ms = Array.from({ length: 12 }, (_, i) => w.joinVia(g, 'U' + i))
  const st = w.ev()
  assert.ok(ms.every((m) => st.nodes.has(m.id)))
  assert.equal(treeView(st, w.owner.id, 3000).invites.find((i) => i.id === g.id).status, 'open')
  assert.ok(activeNotes(st, 3000).some((n) => n.id === g.id))
})

test('a group link expires: joins dated after the expiry are refused', () => {
  const w = world()
  const g = w.group(w.owner, 5, { ts: 5000, ttl: DAY })
  assert.equal(g.note.b.exp, 5000 + DAY)
  const ok = w.joinVia(g, 'Early', { ts: 5000 + DAY - 1 })
  const late = w.joinVia(g, 'Late', { ts: 5000 + DAY + 1 })
  const st = w.ev()
  assert.ok(st.nodes.has(ok.id))
  assert.ok(!st.nodes.has(late.id))
  assert.equal(treeView(st, w.owner.id, 5000 + DAY + 5).invites.find((i) => i.id === g.id).status, 'expired')
  assert.ok(!activeNotes(st, 5000 + DAY + 5).some((n) => n.id === g.id))
  // the time to live is capped at 30 days, and a longer one in a forged record is ignored
  const long = w.group(w.owner, 5, { ttl: 90 * DAY })
  assert.equal(long.note.b.exp - long.note.b.ts, GROUP_TTL.max)
  const own = makeRecord(w.owner, w.room, 'invite', { topic: long.note.b.topic, kh: long.note.b.kh, ipub: long.note.b.ipub, exp: 10 + 90 * DAY, mode: 'standard', grp: 5 }, 10)
  w.recs.push(own)
  assert.ok(![...w.ev().notes.values()].some((n) => n.ts === 10), 'a group link that lives longer than 30 days is not valid')
})

test('the creator, the owner and admins can revoke a group link; nobody else', () => {
  const w = world()
  const adm = w.admin('Adm')
  const adm2 = w.admin('Adm2')
  const mem = w.member('Mem')
  const g = w.group(adm, 10)
  const joined = w.joinVia(g, 'J')
  let st = w.ev()
  assert.ok(st.nodes.has(joined.id))
  assert.equal(st.nodes.get(joined.id).parent, adm.id, 'under the admin who made it')
  const v = (me) => treeView(w.ev(), me, 3000).invites.find((i) => i.id === g.id)
  assert.equal(v(adm.id).canRevoke, true)
  assert.equal(v(adm2.id).canRevoke, true)
  assert.equal(v(w.owner.id).canRevoke, true)
  assert.equal(v(mem.id), undefined, 'a plain member does not even see it')
  // a plain member's cancel is ignored
  w.add(mem, 'cancel', { inv: g.id })
  assert.equal(w.ev().notes.get(g.id).cancelled, null)
  // another admin revokes it: still counts the earlier joiner, refuses later ones
  w.add(adm2, 'cancel', { inv: g.id })
  st = w.ev()
  assert.equal(st.notes.get(g.id).cancelled, adm2.id)
  const after = w.joinVia(g, 'After')
  assert.ok(!w.ev().nodes.has(after.id))
  assert.ok(w.ev().nodes.has(joined.id), 'people who already joined stay')
  assert.equal(treeView(w.ev(), w.owner.id, 3000).invites.find((i) => i.id === g.id).status, 'cancelled')
  assert.ok(!activeNotes(w.ev(), 3000).some((n) => n.id === g.id))
  // the creator can revoke their own
  const g2 = w.group(adm, 5)
  w.add(adm, 'cancel', { inv: g2.id })
  assert.equal(w.ev().notes.get(g2.id).cancelled, adm.id)
  // and the owner can revoke an admin's
  const g3 = w.group(adm, 5)
  w.add(w.owner, 'cancel', { inv: g3.id })
  assert.equal(w.ev().notes.get(g3.id).cancelled, w.owner.id)
})

test('a group link signed by a non-admin is rejected by every device; personal invites stay one use', () => {
  const w = world()
  const mem = w.member('Mem')
  const forged = w.group(mem, 50)
  const st = w.ev()
  assert.ok(!st.notes.has(forged.id), 'the record is ignored')
  assert.ok(st.rejected > 0)
  const j = w.joinVia(forged, 'Sneak')
  assert.ok(!w.ev().nodes.has(j.id), 'nobody can join through it')
  // the same device evaluated by another reader agrees
  const other = generateIdentity()
  assert.ok(!evaluateTree(w.recs, { room: w.room, reader: other }).notes.has(forged.id))
  // a member who is promoted afterwards does not make an older record valid
  w.add(w.owner, 'role', { target: mem.id, role: 'admin' })
  assert.ok(!w.ev().notes.has(forged.id), 'still ignored: it was not valid when it was made')
  // an admin who is demoted can no longer make joins through a link they made
  const adm = w.admin('Adm')
  const g = w.group(adm, 10)
  const ok = w.joinVia(g, 'Fine')
  assert.ok(w.ev().nodes.has(ok.id))
  w.add(w.owner, 'role', { target: adm.id, role: 'member' })
  const late = w.joinVia(g, 'Late')
  assert.ok(!w.ev().nodes.has(late.id), 'a link of someone who is no longer an admin stops working')
  assert.ok(!activeNotes(w.ev(), 3000).some((n) => n.id === g.id))
  // personal invites made by an owner are still one use
  const keys = deriveInviteKeys(generateInvite().phrase)
  const note = makeInviteNote(w.owner, w.room, keys, { ts: w.tick() })
  w.recs.push(note)
  const p1 = makeJoin(generateIdentity(), w.room, note, keys, { ts: w.tick() })
  const p2 = makeJoin(generateIdentity(), w.room, note, keys, { ts: w.tick() })
  w.recs.push(p1, p2)
  const st2 = w.ev()
  assert.ok(st2.nodes.has(p1.b.by))
  assert.ok(!st2.nodes.has(p2.b.by), 'the second person with a personal invite is refused')
  assert.equal(st2.notes.get(recordId(note.b)).group, false)
})

test('a wrong signature or a stripped use limit cannot be forged onto a group link', () => {
  const w = world()
  const g = w.group(w.owner, 2)
  // someone changes the limit in the signed record: the signature no longer matches
  const bumped = { b: { ...g.note.b, grp: 1000 }, s: g.note.s }
  assert.equal(acceptRecord(bumped, w.room), null)
  // dropping the group field turns it into a personal invite, but it is a different (unsigned) record
  const { grp, ...rest } = g.note.b
  assert.equal(acceptRecord({ b: rest, s: g.note.s }, w.room), null)
  // bad limits are refused by the schema
  assert.equal(cleanRecord({ b: { ...g.note.b, grp: -1 }, s: g.note.s }), null)
  assert.equal(cleanRecord({ b: { ...g.note.b, grp: 2.5 }, s: g.note.s }), null)
  assert.equal(cleanRecord({ b: { ...g.note.b, grp: 5000 }, s: g.note.s }), null)
})

test('spam rules: group joins count in the creator\'s branch like personal invites', () => {
  const w = world()
  const adm = w.admin('Adm')
  const g = w.group(adm, 10)
  const ms = ['A', 'B', 'C'].map((n) => w.joinVia(g, n))
  let st = w.ev()
  assert.equal(counters(st).per.get(adm.id).groupJoins, 3)
  assert.equal(counters(st).branch.get(adm.id).size, 4)
  // the owner removes one of them for spam, confirming them: it shows against the admin
  w.add(w.owner, 'prune', { target: ms[0].id, branch: false, spam: true, keep: [] })
  st = w.ev()
  assert.equal(counters(st).per.get(adm.id).spammersInvited, 1)
  assert.equal(counters(st).branch.get(adm.id).confirmed, 1)
  assert.equal(counters(st).branch.get(adm.id).removed, 1)
  // removing the admin's whole branch removes everyone who joined through the link
  w.add(w.owner, 'prune', { target: adm.id, branch: true, spam: false, keep: [] })
  st = w.ev()
  for (const m of ms) assert.ok(st.banned.has(m.id))
  // a removed creator's link stops working
  const late = w.joinVia(g, 'Late')
  assert.ok(!w.ev().nodes.has(late.id))
})

test('the link carries the use limit in its ticket, and words alone are enough', () => {
  const w = world()
  const phrase = generateInvite().phrase
  const keys = deriveInviteKeys(phrase)
  const note = makeInviteNote(w.owner, w.room, keys, { ts: w.tick(), group: 25 })
  const link = inviteLink(phrase, { b: note.b, s: note.s })
  const t = ticketFromLink(link)
  assert.equal(t.b.grp, 25)
  assert.equal(t.s, note.s)
  assert.equal(ticketFromLink(link.replace(/\?.*$/, '')), null, 'a link without its ticket still has the words')
})
