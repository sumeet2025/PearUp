import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestnet } from './helpers.mjs'
import { createRoomManager } from '../lib/room-manager.mjs'
import { generateIdentity } from '../lib/identity.mjs'
import { generateInvite, deriveInviteKeys, inviteLink } from '../lib/invite.mjs'
import { makeInviteNote } from '../lib/tree.mjs'

// Group links over a local DHT: the owner and admins make them, many people use
// the same words, the limit and revoking are enforced, and a forged group record
// from a plain member is ignored by everyone.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until (fn, ms = 25000, label = 'condition') {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (fn()) return true } catch {}
    await sleep(100)
  }
  throw new Error('timed out: ' + label)
}

function manager (testnet, name) {
  const events = []
  const identity = generateIdentity()
  const mgr = createRoomManager({
    emit: (ev, d = {}) => events.push({ ev, ...d }),
    swarmOptions: { bootstrap: testnet.bootstrap },
    flushTimeout: 2000,
    testHooks: true,
    identity
  })
  const last = (ev, pred = () => true) => [...events].reverse().find((e) => e.ev === ev && pred(e))
  const p = { name, mgr, events, identity, ipk: identity.id, last }
  p.send = (cmd) => mgr.command(cmd)
  p.treeRoom = () => last('room-opened', (e) => e.kind === 'tree')?.id
  p.view = () => last('tree', (e) => e.room === p.treeRoom())?.view
  p.errors = () => events.filter((e) => e.ev === 'join-error')
  p.opened = () => events.filter((e) => e.ev === 'room-opened')
  p.invite = async (extra = {}) => {
    const before = events.filter((e) => e.ev === 'invite-created').length
    await p.send({ cmd: 'invite-create', room: p.treeRoom(), ...extra })
    await until(() => events.filter((e) => e.ev === 'invite-created').length > before, 15000, name + ' invite')
    return last('invite-created')
  }
  return p
}

async function world (t) {
  const testnet = await startTestnet()
  const ps = []
  t.after(async () => { for (const p of ps) await p.mgr.destroy().catch(() => {}); await testnet.destroy() })
  const mk = (name) => { const p = manager(testnet, name); ps.push(p); return p }
  return { mk }
}

async function joinWith (p, text) {
  await p.send({ cmd: 'join', nick: p.name, invite: text })
  await until(() => p.treeRoom(), 40000, p.name + ' admitted')
  return p.treeRoom()
}

const MSG = "This invite was already used, has expired, or isn't valid. Ask for a new one."

test('group link: several people join with the same words, up to the limit, then it is refused', { timeout: 300000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Crowd' })
  await until(() => O.last('invite-created'), 20000)
  const room = O.treeRoom()
  const g = await O.invite({ group: 2, ttl: 24 * 3600e3 })
  assert.equal(g.group, true)
  assert.equal(g.limit, 2)
  assert.match(g.link, /^pearup:\/\/join\/[a-z-]+\?t=/)
  assert.ok(g.exp - Date.now() < 25 * 3600e3)

  const A = mk('A'); const B = mk('B')
  assert.equal(await joinWith(A, g.link), room, 'the first person gets in (full link)')
  const stripped = g.link.replace(/\?.*$/, '')
  assert.ok(!stripped.includes('?'))
  assert.equal(await joinWith(B, stripped), room, 'the second person gets in with the words only (stripped link)')
  await until(() => O.view()?.nodes.some((n) => n.ipk === A.ipk && n.parent === O.ipk) && O.view()?.nodes.some((n) => n.ipk === B.ipk && n.parent === O.ipk), 30000, 'both under the owner')
  const row = O.view().invites.find((i) => i.id === g.id)
  assert.equal(row.group, true)
  assert.deepEqual([...row.uses].sort(), [A.ipk, B.ipk].sort())
  assert.equal(row.status, 'full')
  const joins = O.view().log.filter((e) => e.t === 'join' && e.group)
  assert.equal(joins.length, 2)
  assert.ok(joins.every((e) => e.group.id === g.id), 'the log says which link they used')

  // limit reached: a third person (words, link, plain phrase) gets the standard error and no room
  const C = mk('C')
  await C.send({ cmd: 'join', nick: 'C', invite: g.phrase })
  await until(() => C.errors().length > 0, 45000, 'third person refused')
  assert.equal(C.errors()[0].error, MSG)
  assert.equal(C.opened().length, 0, 'no new room')
  const D = mk('D')
  await D.send({ cmd: 'join', nick: 'D', invite: g.link })
  await until(() => D.errors().length > 0, 45000, 'link refused too')
  assert.equal(D.errors()[0].error, MSG)
  assert.equal(D.opened().length, 0)
  assert.equal(O.view().nodes.length, 3)
})

test('group link: an admin makes one, joiners go under the admin, and revoking stops new joins', { timeout: 300000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Admins' })
  await until(() => O.last('invite-created'), 20000)
  const room = O.treeRoom()
  const Adm = mk('Adm'); await joinWith(Adm, O.last('invite-created').phrase)
  const Mem = mk('Mem'); await joinWith(Mem, (await O.invite()).phrase)
  await until(() => [Adm, Mem].every((p) => O.view()?.nodes.some((n) => n.ipk === p.ipk)), 25000, 'owner has the tree')
  await O.send({ cmd: 'tree-role', room, target: Adm.ipk, role: 'admin' })
  await until(() => Adm.view()?.myRole === 'admin', 25000, 'admin role arrives')

  // a plain member cannot make one
  const memBefore = Mem.events.filter((e) => e.ev === 'invite-created').length
  await Mem.send({ cmd: 'invite-create', room, group: 5 })
  await sleep(500)
  assert.equal(Mem.events.filter((e) => e.ev === 'invite-created').length, memBefore, 'no group link for a member')
  assert.ok(Mem.events.some((e) => e.ev === 'toast' && /Only the owner and admins can make group links/.test(e.text)))

  // the admin can
  const g = await Adm.invite({ group: 10 })
  const U1 = mk('U1'); const U2 = mk('U2')
  await joinWith(U1, g.phrase)
  await joinWith(U2, g.phrase)
  await until(() => O.view()?.nodes.filter((n) => n.parent === Adm.ipk).length === 2, 30000, 'both under the admin')
  const row = () => O.view().invites.find((i) => i.id === g.id)
  assert.equal(row().uses.length, 2)
  assert.equal(row().canRevoke, true)

  // the owner (not the creator) revokes it
  await O.send({ cmd: 'invite-cancel', room, id: g.id })
  await until(() => row().status === 'cancelled' && Adm.view().invites.find((i) => i.id === g.id)?.status === 'cancelled', 25000, 'revoked everywhere')
  const late = mk('Late')
  await late.send({ cmd: 'join', nick: 'Late', invite: g.phrase })
  await until(() => late.errors().length > 0, 45000, 'revoked link refused')
  assert.equal(late.errors()[0].error, MSG)
  assert.equal(late.opened().length, 0)
  assert.ok(O.view().nodes.some((n) => n.ipk === U1.ipk), 'people who already joined stay')
})

test('group link: a record signed by a plain member is ignored by every device', { timeout: 300000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Forged' })
  await until(() => O.last('invite-created'), 20000)
  const room = O.treeRoom()
  const Mem = mk('Mem'); await joinWith(Mem, O.last('invite-created').phrase)
  const Other = mk('Other'); await joinWith(Other, (await O.invite()).phrase)
  await until(() => [Mem, Other].every((p) => O.view()?.nodes.some((n) => n.ipk === p.ipk)), 25000, 'tree replicated')
  await until(() => Other.view()?.recordCount >= 4 && Mem.view()?.recordCount >= 4, 25000, 'members have the log')

  // a modified client of the member signs a group link and gossips it
  const phrase = generateInvite().phrase
  const keys = deriveInviteKeys(phrase)
  const forged = makeInviteNote(Mem.identity, room, keys, { group: 50 })
  await Mem.send({ cmd: '_inject-record', room, rec: { b: forged.b, s: forged.s, k: forged.k } })
  const before = O.view().recordCount
  await sleep(4000)
  // it never shows up as an invite, and nobody can use it
  assert.ok(!O.view().invites.some((i) => i.group), 'the owner ignores it')
  assert.equal(O.view().recordCount, before, 'it is not even logged as valid')
  const X = mk('X')
  await X.send({ cmd: 'join', nick: 'X', invite: inviteLink(phrase, { b: forged.b, s: forged.s }) })
  await until(() => X.errors().length > 0, 45000, 'forged link refused')
  assert.equal(X.opened().length, 0)
  assert.ok(!O.view().nodes.some((n) => n.ipk === X.ipk))
})

test('group link name: signed into the link, replicated to joiners, and "No limit" rooms hold 64', { timeout: 300000 }, async (t) => {
  const { mk } = await world(t)
  const O = mk('Owner')
  await O.send({ cmd: 'create', type: 'tree', nick: 'Owner', name: 'Named', max: 0 })
  await until(() => O.last('invite-created'), 20000)
  assert.equal(O.last('room-opened').max, 64, 'No limit is stored as 64')
  const g = await O.invite({ group: 5, label: '  Fam\u202eily\n' })
  assert.equal(g.label, 'Fam ily', 'the name is cleaned')
  const A = mk('A')
  await joinWith(A, g.phrase)
  await until(() => A.view()?.invites.some((i) => i.id === g.id && i.label === 'Fam ily') || A.view()?.log.some((e) => e.t === 'join' && e.group && e.group.label === 'Fam ily'), 30000, 'joiner sees the name')
  const node = A.view().nodes.find((n) => n.ipk === A.ipk)
  assert.equal(node.viaGroupLabel, 'Fam ily')
})
