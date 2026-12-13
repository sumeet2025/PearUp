// Run inside the Bare runtime by report-bare.test.mjs: seals a report and tries to open it as the owner and as the reported member.
import { generateIdentity } from '../lib/identity.mjs'
import { makeGenesis, makeInviteNote, makeJoin, makeReport, evaluateTree } from '../lib/tree.mjs'
import { generateInvite, deriveInviteKeys, _setKdfParamsForTests } from '../lib/invite.mjs'
_setKdfParamsForTests({ ops: 1, mem: 8 * 1024 * 1024 })
const o = generateIdentity(); const g = makeGenesis(o, { ts: 1000 }); const room = g.b.room
const recs = [g]
const join = (inv, ts) => { const me = generateIdentity(); const k = deriveInviteKeys(generateInvite('standard').phrase); const n = makeInviteNote(inv, room, k, { ts }); recs.push(n, makeJoin(me, room, n, k, { ts: ts + 1 })); return me }
const a = join(o, 2000); const b = join(o, 3000)
const r = makeReport(a, evaluateTree(recs, { room }), { target: b.id, text: 'x' }, 5000)
recs.push(r)
const st = evaluateTree(recs, { room, reader: o })
const st2 = evaluateTree(recs, { room, reader: b })
const readable = (x) => [...x.reports.values()].filter((y) => y.readable).length
Bare.IPC.write(JSON.stringify({ owner: readable(st), target: readable(st2), boxes: r.b.boxes.length, points: st2.nodes.get(a.id).points }) + '\n')
