import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import './helpers.mjs'
import { generateIdentity } from '../lib/identity.mjs'
import { generateInvite, deriveInviteKeys } from '../lib/invite.mjs'
import {
  makeGenesis, makeInviteNote, makeJoin, makeRecord, evaluateTree, acceptRecord, cleanRecord,
  recordId, treeView, signRecord, cleanGroupLabel, GROUP_LABEL_MAX
} from '../lib/tree.mjs'
import { cleanMax, MAX_MEMBERS, DEFAULT_MAX_MEMBERS } from '../lib/protocol.mjs'

const src = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8')

function world () {
  const owner = generateIdentity()
  const g = makeGenesis(owner, { name: 'Test', ts: 1000 })
  const room = g.b.room
  const recs = [g]
  let t = 2000
  const tick = () => (t += 10)
  const group = (by, limit, label) => {
    const keys = deriveInviteKeys(generateInvite().phrase)
    const note = makeInviteNote(by, room, keys, { ts: tick(), group: limit, label })
    recs.push(note)
    return { note, keys, id: recordId(note.b) }
  }
  const join = (g, nick) => {
    const me = generateIdentity()
    recs.push(makeJoin(me, room, g.note, g.keys, { nick, ts: tick() }))
    return me
  }
  return { owner, room, recs, group, join, ev: (reader = owner) => evaluateTree(recs, { room, reader }) }
}

test('group link names: cleaned, bounded, one line', () => {
  assert.equal(cleanGroupLabel('  Family  '), 'Family')
  assert.equal(cleanGroupLabel('Work\n\nfriends\t'), 'Work friends')
  assert.equal(cleanGroupLabel('Fam\u202eily\u200b'), 'Fam ily')
  assert.equal(Array.from(cleanGroupLabel('x'.repeat(100))).length, GROUP_LABEL_MAX)
  assert.equal(cleanGroupLabel(42), '')
  assert.equal(cleanGroupLabel('   '), '')
})

test('group link names: part of the signed record, only on group links', () => {
  const w = world()
  const g = w.group(w.owner, 5, 'Family')
  assert.equal(g.note.b.label, 'Family')
  assert.ok(acceptRecord(g.note, w.room))
  // changing or removing the name breaks the signature
  const changed = { ...g.note, b: { ...g.note.b, label: 'Work' } }
  assert.equal(acceptRecord(changed, w.room), null)
  const stripped = { ...g.note, b: { ...g.note.b } }
  delete stripped.b.label
  assert.equal(acceptRecord(stripped, w.room), null)
  // a name that isn't in its clean form is refused
  const dirty = signRecord(w.owner, { ...g.note.b, label: ' Family ' })
  assert.equal(cleanRecord(dirty), null)
  // a name on a personal invite is refused
  const keys = deriveInviteKeys(generateInvite().phrase)
  const personal = makeInviteNote(w.owner, w.room, keys, {})
  const bad = signRecord(w.owner, { ...personal.b, label: 'Family' })
  assert.equal(cleanRecord(bad), null)
  // unnamed group links are unchanged
  const plain = w.group(w.owner, 5)
  assert.equal(plain.note.b.label, undefined)
  assert.ok(acceptRecord(plain.note, w.room))
})

test('group link names: shown in the Invites list, the log and the tree inspector', () => {
  const w = world()
  const fam = w.group(w.owner, 5, 'Family')
  const plain = w.group(w.owner, 5)
  const maya = w.join(fam, 'Maya')
  w.join(plain, 'Noam')
  const v = treeView(w.ev(), w.owner.id, 9000)
  const row = v.invites.find((i) => i.id === fam.id)
  assert.equal(row.label, 'Family')
  assert.equal(v.invites.find((i) => i.id === plain.id).label, '')
  const made = v.log.find((e) => e.id === fam.id)
  assert.equal(made.group.label, 'Family')
  assert.equal(v.log.find((e) => e.id === plain.id).group.label, undefined)
  const joined = v.log.find((e) => e.t === 'join' && e.by === maya.id)
  assert.equal(joined.group.label, 'Family')
  const node = v.nodes.find((n) => n.ipk === maya.id)
  assert.equal(node.viaGroup, true)
  assert.equal(node.viaGroupLabel, 'Family')
})

test('room limits: No limit (0) is stored as 64; older values keep working', () => {
  assert.equal(cleanMax(0), MAX_MEMBERS)
  assert.equal(MAX_MEMBERS, 64)
  for (const n of [2, 4, 5, 8, 10, 16, 25, 32, 50, 64]) assert.equal(cleanMax(n), n)
  for (const bad of [1, 65, -1, 2.5, 'x', null, undefined]) assert.equal(cleanMax(bad), DEFAULT_MAX_MEMBERS)
})

test('UI: Max members offers 5, 10, 25, 50, No limit; group link form has an optional name', () => {
  const html = src('renderer/index.html')
  const sel = /<select id="create-max"[\s\S]*?<\/select>/.exec(html)[0]
  const opts = [...sel.matchAll(/<option value="(\d+)"[^>]*>([^<]+)<\/option>/g)].map((m) => [m[1], m[2]])
  assert.deepEqual(opts, [['5', '5'], ['10', '10'], ['25', '25'], ['50', '50'], ['0', 'No limit']])
  assert.match(sel, /value="10" selected/)
  const gl = /<select id="group-limit"[\s\S]*?<\/select>/.exec(html)[0]
  assert.deepEqual([...gl.matchAll(/<option value="(\d+)"/g)].map((m) => m[1]), ['5', '10', '25', '50', '0'])
  assert.match(html, /Name \(optional\)\s*<input id="group-name" type="text" maxlength="40"/)
  assert.match(html, /id="group-room-hint"/)
  const app = src('renderer/app.js')
  assert.match(app, /label: name/)
  assert.match(app, /function groupRoomHint/)
})
