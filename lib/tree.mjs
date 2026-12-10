// Invite tree: the signed, replicated record of who invited whom, plus the
// moderation log (roles, invite rights, prunes, spam reports, room policy).
//
// Every record is signed by the device identity in `by` and bound to one room.
// Records are only ever added. Every member keeps the same set (union merge),
// and `evaluateTree` turns the set into the same tree on every device: records
// are applied in (ts, id) order, permissions are checked against the tree as
// it stood at that point, and automatic policy actions are pure functions of
// the counters, so every peer agrees without the owner being online.
//
//   record = { b: body, s: signature, k?: invite proof key (invite notes only) }
//   body   = { v: 4, t: type, room, by, ts, ...fields }
//
// The invite words never appear in a record. An invite note carries the
// Argon2id-derived meeting topic and proof key of the words (the words
// themselves can't be recovered from them), and the hash of that key is what
// the inviter signs.
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import sodium from 'sodium-universal'

export const TREE_VERSION = 4
export const MAX_RECORDS = 2000
export const MAX_KEEP = 64
export const MAX_FUTURE_SKEW = 10 * 60 * 1000 // records dated further ahead than this are refused on receipt
export const INVITE_TTL = {
  standard: { def: 24 * 3600e3, max: 7 * 24 * 3600e3 }, // 6 words
  high: { def: 30 * 24 * 3600e3, max: 365 * 24 * 3600e3 } // 12 words
}
// Group links (owner and admins only): many people can join with the same words.
export const GROUP_TTL = { def: 7 * 24 * 3600e3, max: 30 * 24 * 3600e3 }
export const GROUP_MAX_USES = 1000 // 0 = no limit
export const GROUP_LABEL_MAX = 40 // optional name of a group link, in characters
export const DEFAULT_POLICY = Object.freeze({
  quota: 10, // invites per member (0 = unlimited); owner and admins have no quota
  spamRevoke: 2, // confirmed spammers invited -> inviter loses invite rights (0 = off)
  spamRemove: 5, // confirmed spammers invited -> inviter is removed (0 = off)
  falseReports: 3 // dismissed reports -> reporter can no longer report (0 = off)
})

const D_REC = b4a.from('pearup/v4/record')
const D_RID = 'pearup/v4/rid'
const D_TAG = b4a.from('pearup/v4/redeem')
const D_ROOM_TOPIC = 'pearup/v4/room-topic'
const D_ROOM_SECRET = 'pearup/v4/room-secret'
const D_REPORT_INNER = b4a.from('pearup/v4/report-inner')
const MAX_BOXES = 40 // judges + the reporter (a room holds 32 people)
const MAX_BOX_LEN = 1800
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

const HEX = (n) => new RegExp('^[0-9a-f]{' + n + '}$')
const IDENT_RE = HEX(64)
const SIG_RE = HEX(128)
const ROOM_RE = HEX(8)
const RID_RE = HEX(32)
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isStr = (v, max, min = 0) => typeof v === 'string' && v.length >= min && v.length <= max
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max
const isNum = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0

function cleanText (v, max) {
  if (typeof v !== 'string') return ''
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max).trim()
}

// ------------------------------------------------------------ keys, ids
function h (ns, data) {
  return crypto.hash([b4a.from(ns), data])
}

export function roomIdFor (owner, nonce) {
  return b4a.toString(h(D_RID, b4a.from(owner + '/' + nonce)), 'hex').slice(0, 8)
}

// The hidden room key -> the room's meeting topic and membership secret.
export function roomKeys (keyHex) {
  const key = b4a.from(keyHex, 'hex')
  return { topic: h(D_ROOM_TOPIC, key), secret: h(D_ROOM_SECRET, key) }
}

export function newRoomKey () {
  return b4a.toString(crypto.randomBytes(32), 'hex')
}

export function keyHash (keyHex) {
  return b4a.toString(crypto.hash(b4a.from(keyHex, 'hex')), 'hex')
}

// The invite's own Ed25519 key pair, seeded from the words (deriveInviteKeys().sign).
export function inviteKeyPair (signSeed) {
  const publicKey = b4a.allocUnsafe(sodium.crypto_sign_PUBLICKEYBYTES)
  const secretKey = b4a.allocUnsafe(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_seed_keypair(publicKey, secretKey, signSeed)
  return { publicKey, secretKey }
}

function redeemMessage (room, inv, joiner) {
  return b4a.concat([D_TAG, b4a.from(room + '/' + inv + '/' + joiner)])
}

// Proof that the joiner knew the invite words, bound to the room, the invite
// and the joiner's device: a signature by the invite key pair. Anyone can check
// it against the public key in the inviter's note, and nobody without the words
// (not even a member who serves the invite) can make one.
export function redeemSig (signSeed, room, inv, joiner) {
  const kp = inviteKeyPair(signSeed)
  const sig = b4a.allocUnsafe(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, redeemMessage(room, inv, joiner), kp.secretKey)
  return b4a.toString(sig, 'hex')
}

export function verifyRedeem (ipubHex, sigHex, room, inv, joiner) {
  if (!IDENT_RE.test(ipubHex || '') || !SIG_RE.test(sigHex || '')) return false
  try {
    return sodium.crypto_sign_verify_detached(b4a.from(sigHex, 'hex'), redeemMessage(room, inv, joiner), b4a.from(ipubHex, 'hex'))
  } catch {
    return false
  }
}

// stable JSON: object keys sorted, so every device signs the same bytes
export function canonical (v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']'
  if (isObj(v)) return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}'
  return JSON.stringify(v)
}

function bodyBytes (body) {
  return b4a.concat([D_REC, b4a.from(canonical(body))])
}

export function recordId (body) {
  return b4a.toString(crypto.hash(bodyBytes(body)), 'hex').slice(0, 32)
}

export function signRecord (identity, body) {
  const b = { ...body, v: TREE_VERSION, by: identity.id }
  const sig = b4a.allocUnsafe(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, bodyBytes(b), identity.secretKey)
  return { b, s: b4a.toString(sig, 'hex') }
}

export function verifyRecord (rec) {
  if (!rec || !isObj(rec.b) || !SIG_RE.test(rec.s || '') || !IDENT_RE.test(rec.b.by || '')) return false
  try {
    return sodium.crypto_sign_verify_detached(b4a.from(rec.s, 'hex'), bodyBytes(rec.b), b4a.from(rec.b.by, 'hex'))
  } catch {
    return false
  }
}

// Optional name of a group link ("Family"). One line, no control or invisible
// direction characters, spaces collapsed, trimmed, at most GROUP_LABEL_MAX characters.
const LABEL_BAD = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g
export function cleanGroupLabel (v) {
  if (typeof v !== 'string') return ''
  const t = v.replace(LABEL_BAD, ' ').replace(/\s+/g, ' ').trim()
  return Array.from(t).slice(0, GROUP_LABEL_MAX).join('').trim()
}

// ------------------------------------------------------------ schema
// Rebuilds a record field by field (unknown fields dropped). Returns null when
// malformed. The signature is checked separately over exactly these fields, so
// a record with extra fields simply fails verification.
export function cleanRecord (rec) {
  if (!isObj(rec) || !isObj(rec.b) || typeof rec.s !== 'string' || !SIG_RE.test(rec.s)) return null
  const x = rec.b
  if (x.v !== TREE_VERSION || !ROOM_RE.test(x.room) || !IDENT_RE.test(x.by) || !isNum(x.ts) || !isStr(x.t, 12, 1)) return null
  const b = { v: TREE_VERSION, t: x.t, room: x.room, by: x.by, ts: x.ts }
  const ident = (k) => { if (!IDENT_RE.test(x[k])) throw new Error(k); b[k] = x[k] }
  const rid = (k) => { if (!RID_RE.test(x[k])) throw new Error(k); b[k] = x[k] }
  const bool = (k) => { if (typeof x[k] !== 'boolean') throw new Error(k); b[k] = x[k] }
  const text = (k, max) => { if (x[k] != null) { if (!isStr(x[k], max)) throw new Error(k); b[k] = x[k] } }
  const int = (k, min, max) => { if (!isInt(x[k], min, max)) throw new Error(k); b[k] = x[k] }
  try {
    switch (x.t) {
      case 'genesis':
        if (!HEX(32).test(x.nonce)) return null
        b.nonce = x.nonce
        text('name', 48)
        text('nick', 32)
        break
      case 'invite':
        ident('topic'); ident('kh'); ident('ipub')
        if (!isNum(x.exp)) return null
        b.exp = x.exp
        if (x.mode !== 'standard' && x.mode !== 'high') return null
        b.mode = x.mode
        // a group link: how many people may join with it (0 = no limit). Absent = personal, one use.
        if (x.grp != null) int('grp', 0, GROUP_MAX_USES)
        // an optional name for a group link; only on group links, and only in its clean form
        if (x.label != null) {
          if (x.grp == null || !isStr(x.label, GROUP_LABEL_MAX * 2, 1) || cleanGroupLabel(x.label) !== x.label) throw new Error('label')
          b.label = x.label
        }
        break
      case 'cancel': rid('inv'); break
      case 'join':
        rid('inv')
        if (!SIG_RE.test(x.isig)) return null
        b.isig = x.isig
        text('nick', 32)
        break
      case 'adopt': ident('target'); text('nick', 32); break
      case 'role':
        ident('target')
        if (x.role !== 'admin' && x.role !== 'member') return null
        b.role = x.role
        break
      case 'rights':
        ident('target'); bool('invite')
        if (x.quota != null) int('quota', 0, 1000)
        break
      case 'prune':
        ident('target'); bool('branch'); bool('spam')
        if (!Array.isArray(x.keep) || x.keep.length > MAX_KEEP || !x.keep.every((k) => IDENT_RE.test(k))) return null
        b.keep = [...new Set(x.keep)].sort()
        // members this spam removal confirms as spammers (besides the target); the
        // remover works this out from the reports they can read, because reports
        // are sealed and not every device can open them
        if (x.confirm != null) {
          if (!Array.isArray(x.confirm) || x.confirm.length > MAX_KEEP || !x.confirm.every((k) => IDENT_RE.test(k))) return null
          b.confirm = [...new Set(x.confirm)].sort()
        }
        text('note', 120)
        break
      case 'unprune': rid('prune'); break
      case 'report':
        // sealed: signed by a throwaway key, readable only by the judges (see makeReport)
        if (!Array.isArray(x.boxes) || x.boxes.length < 1 || x.boxes.length > MAX_BOXES || !x.boxes.every((k) => isStr(k, MAX_BOX_LEN, 8) && BASE64_RE.test(k))) return null
        b.boxes = x.boxes
        break
      case 'dismiss': rid('report'); break
      case 'reopen': rid('report'); break
      case 'override':
        ident('target')
        if (!['invite', 'remove', 'report'].includes(x.what)) return null
        b.what = x.what
        break
      case 'policy':
        int('quota', 0, 1000); int('spamRevoke', 0, 100); int('spamRemove', 0, 100); int('falseReports', 0, 100)
        break
      default:
        return null
    }
  } catch {
    return null
  }
  const out = { b, s: rec.s }
  if (x.t === 'invite' && typeof rec.k === 'string' && IDENT_RE.test(rec.k)) out.k = rec.k
  return out
}

// Clean + verify + bound to `room`. `now` (optional) refuses far-future records.
export function acceptRecord (rec, room, now) {
  const c = cleanRecord(rec)
  if (!c || c.b.room !== room || !verifyRecord(c)) return null
  if (now != null && c.b.ts > now + MAX_FUTURE_SKEW) return null
  if (c.b.t === 'invite' && c.k && keyHash(c.k) !== c.b.kh) delete c.k
  return c
}

// ------------------------------------------------------------ builders
export function makeGenesis (identity, { name = '', nick = '', ts = Date.now(), nonce } = {}) {
  nonce = nonce || b4a.toString(crypto.randomBytes(16), 'hex')
  const room = roomIdFor(identity.id, nonce)
  return signRecord(identity, { t: 'genesis', room, ts, nonce, ...(name ? { name: cleanText(name, 48) } : {}), ...(nick ? { nick: cleanText(nick, 32) } : {}) })
}

// `inviteKeys` = deriveInviteKeys(words) from invite.mjs: { topic, secret, sign }
// `group` (a use limit, 0 = no limit) makes it a group link; only the owner and
// admins' group links are valid, every device checks that when it reads the log.
export function makeInviteNote (identity, room, inviteKeys, { mode = 'standard', ttl, ts = Date.now(), group = null, label = '' } = {}) {
  const isGroup = group !== null && group !== undefined
  const lim = isGroup ? GROUP_TTL : INVITE_TTL[mode === 'high' ? 'high' : 'standard']
  const life = Math.min(Math.max(60e3, ttl || lim.def), lim.max)
  const k = b4a.toString(inviteKeys.secret, 'hex')
  const rec = signRecord(identity, {
    t: 'invite', room, ts, topic: b4a.toString(inviteKeys.topic, 'hex'), kh: keyHash(k), ipub: b4a.toString(inviteKeyPair(inviteKeys.sign).publicKey, 'hex'), exp: ts + life, mode: mode === 'high' ? 'high' : 'standard',
    ...(isGroup ? { grp: Math.max(0, Math.min(GROUP_MAX_USES, Math.floor(Number(group)) || 0)) } : {}),
    ...(isGroup && cleanGroupLabel(label) ? { label: cleanGroupLabel(label) } : {})
  })
  rec.k = k
  return rec
}

// `note` is the invite record or its id; `inviteKeys` = deriveInviteKeys(words)
export function makeJoin (identity, room, note, inviteKeys, { nick = '', ts = Date.now() } = {}) {
  const inv = typeof note === 'string' ? note : recordId(note.b)
  return signRecord(identity, { t: 'join', room, ts, inv, isig: redeemSig(inviteKeys.sign, room, inv, identity.id), ...(nick ? { nick: cleanText(nick, 32) } : {}) })
}

export function makeRecord (identity, room, t, fields = {}, ts = Date.now()) {
  return signRecord(identity, { t, room, ts, ...fields })
}


// ------------------------------------------------------------ sealed reports
// A spam report must not tell the reported person (or anyone else who isn't
// judging it) who made it. The signed log is copied to every member, so the
// report is stored sealed:
//   outer record  = { t: 'report', by: <throwaway public key>, boxes: [...] }, signed
//                   by that throwaway key. It shows nothing but "a report exists".
//   each box      = crypto_box_seal(judge's key, inner) for one judge, plus the reporter.
//   inner         = { r: reporter, s: reporter's signature, t: target, u, x, w }, where the
//                   signature covers the room, the throwaway key, the target, the message id,
//                   the excerpt and the reason, so only a real member can file a report and
//                   nobody can re-wrap or invent one in someone else's name.
// Judges = the owner, the admins and the reported person's inviter chain (the
// same people who get the alert). The reported person is never one of them.
// A device that can't open any box simply doesn't see the report.
const curveKeys = new WeakMap()
function curveOf (identity) {
  let k = curveKeys.get(identity)
  if (!k) {
    const pk = b4a.allocUnsafe(sodium.crypto_box_PUBLICKEYBYTES)
    const sk = b4a.allocUnsafe(sodium.crypto_box_SECRETKEYBYTES)
    sodium.crypto_sign_ed25519_pk_to_curve25519(pk, identity.publicKey)
    sodium.crypto_sign_ed25519_sk_to_curve25519(sk, identity.secretKey)
    k = { pk, sk }
    curveKeys.set(identity, k)
  }
  return k
}

function reportInnerMessage (room, eph, f) {
  return b4a.concat([D_REPORT_INNER, b4a.from(canonical({ room, eph, target: f.target, uid: f.uid || '', text: f.text || '', reason: f.reason || '' }))])
}

// The people who may read a report about `target` filed by `reporter`.
export function reportJudges (st, target, reporter) {
  const out = new Set(alertRecipients(st, target))
  out.add(reporter)
  out.delete(target)
  return [...out].filter((x) => st.nodes.has(x) && IDENT_RE.test(x))
}

// Builds the sealed report record, or null when there is nobody to read it.
// f = { target, uid?, text?, reason? }
export function makeReport (identity, st, f, ts = Date.now()) {
  const eph = { publicKey: b4a.allocUnsafe(sodium.crypto_sign_PUBLICKEYBYTES), secretKey: b4a.allocUnsafe(sodium.crypto_sign_SECRETKEYBYTES) }
  sodium.crypto_sign_keypair(eph.publicKey, eph.secretKey)
  eph.id = b4a.toString(eph.publicKey, 'hex')
  const fields = { target: f.target, uid: cleanText(f.uid || '', 40), text: cleanText(f.text || '', 200), reason: cleanText(f.reason || 'spam', 120) }
  const sig = b4a.allocUnsafe(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, reportInnerMessage(st.room, eph.id, fields), identity.secretKey)
  const inner = b4a.from(JSON.stringify({ r: identity.id, s: b4a.toString(sig, 'hex'), t: fields.target, u: fields.uid, x: fields.text, w: fields.reason }))
  const boxes = []
  for (const j of reportJudges(st, fields.target, identity.id)) {
    try {
      const pk = b4a.allocUnsafe(sodium.crypto_box_PUBLICKEYBYTES)
      sodium.crypto_sign_ed25519_pk_to_curve25519(pk, b4a.from(j, 'hex'))
      const c = b4a.allocUnsafe(inner.length + sodium.crypto_box_SEALBYTES)
      sodium.crypto_box_seal(c, inner, pk)
      boxes.push(b4a.toString(c, 'base64'))
    } catch {}
  }
  if (!boxes.length || boxes.length > MAX_BOXES) return null
  // shuffle, so the position of a box says nothing about who it is for
  for (let i = boxes.length - 1; i > 0; i--) {
    const j = crypto.randomBytes(1)[0] % (i + 1)
    ;[boxes[i], boxes[j]] = [boxes[j], boxes[i]]
  }
  return signRecord(eph, { t: 'report', room: st.room, ts, boxes })
}

const openCache = new Map() // `${reader}/${record id}` -> inner | null
function openReport (reader, room, rec, id) {
  if (!reader || !reader.secretKey) return null
  const ck = reader.id + '/' + id
  if (openCache.has(ck)) return openCache.get(ck)
  let out = null
  const { pk, sk } = curveOf(reader)
  for (const box of rec.b.boxes || []) {
    try {
      const c = b4a.from(box, 'base64')
      if (c.length <= sodium.crypto_box_SEALBYTES) continue
      const m = b4a.allocUnsafe(c.length - sodium.crypto_box_SEALBYTES)
      if (!sodium.crypto_box_seal_open(m, c, pk, sk)) continue
      const j = JSON.parse(b4a.toString(m))
      if (!isObj(j) || !IDENT_RE.test(j.r) || !SIG_RE.test(j.s) || !IDENT_RE.test(j.t)) continue
      if (!isStr(j.u, 40) || !isStr(j.x, 200) || !isStr(j.w, 120)) continue
      const f = { target: j.t, uid: j.u, text: j.x, reason: j.w }
      if (!sodium.crypto_sign_verify_detached(b4a.from(j.s, 'hex'), reportInnerMessage(room, rec.b.by, f), b4a.from(j.r, 'hex'))) continue
      out = { by: j.r, ...f }
      break
    } catch {}
  }
  if (openCache.size > 4000) openCache.delete(openCache.keys().next().value)
  openCache.set(ck, out)
  return out
}

// ------------------------------------------------------------ evaluation
function sortRecords (recs) {
  return recs
    .map((r) => ({ r, id: recordId(r.b) }))
    .sort((a, b) => (a.r.b.t === 'genesis') !== (b.r.b.t === 'genesis')
      ? (a.r.b.t === 'genesis' ? -1 : 1)
      : a.r.b.ts - b.r.b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

// records: iterable of accepted records for ONE room.
// opts.room: the room id; opts.owner: pinned owner identity (optional);
// opts.reader: this device's identity (with its secret key), needed to open the
// sealed spam reports meant for it. Everything else is the same on every device;
// reports are the one thing each device only sees as far as it is a judge.
export function evaluateTree (records, { room, owner = null, reader = null } = {}) {
  const all = sortRecords([...records].filter((r) => r && r.b && r.b.room === room))
  const st = {
    room,
    owner: null,
    genesis: null,
    name: '',
    nodes: new Map(), // ipk -> node
    notes: new Map(), // invite id -> note
    prunes: new Map(), // prune id -> prune
    reports: new Map(), // report id -> report
    policy: { ...DEFAULT_POLICY },
    reader,
    log: [], // applied (valid) records, in order, with a description
    rejected: 0
  }
  const g = all.find((x) => x.r.b.t === 'genesis' && roomIdFor(x.r.b.by, x.r.b.nonce) === room && (!owner || x.r.b.by === owner))
  if (!g) return finish(st)
  st.genesis = g.id
  st.owner = g.r.b.by
  st.name = g.r.b.name || ''
  addNode(st, st.owner, null, g.r.b.ts, 'owner', g.r.b.nick || '', 'genesis')
  st.log.push({ id: g.id, t: 'genesis', by: st.owner, ts: g.r.b.ts })

  for (const { r, id } of all) {
    if (r.b.t === 'genesis') continue
    const ok = apply(st, r, id)
    if (ok && r.b.t === 'report') {
      // the log names the reporter and the target only to devices that can read the report
      const rep = st.reports.get(id)
      st.log.push({ id, t: 'report', by: rep.by, ts: r.b.ts, target: rep.target })
    } else if (ok) st.log.push({ id, t: r.b.t, by: r.b.by, ts: r.b.ts, target: r.b.target || null, inv: r.b.inv || null, grp: r.b.grp ?? null, rec: r.b })
    else st.rejected++
  }
  return finish(st)
}

function addNode (st, ipk, parent, ts, via, nick, rec) {
  const n = {
    ipk, parent, ts, via, nick: nick || '', rec,
    role: ipk === st.owner ? 'owner' : 'member',
    rights: null, // { invite, quota } set by a rights record
    overrides: new Set(),
    banned: new Set(), // prune ids that removed this node (manual)
    confirmed: new Set(), // spam prune ids that confirmed this node as a spammer
    invitesMade: 0
  }
  st.nodes.set(ipk, n)
  return n
}

const isAdmin = (st, ipk) => { const n = st.nodes.get(ipk); return !!n && n.role === 'admin' }
const isStaff = (st, ipk) => ipk === st.owner || isAdmin(st, ipk)

function children (st, ipk) {
  const out = []
  for (const n of st.nodes.values()) if (n.parent === ipk) out.push(n.ipk)
  return out
}

function subtree (st, ipk) {
  const out = []
  const stack = [ipk]
  while (stack.length) {
    const x = stack.pop()
    if (!st.nodes.has(x) || out.includes(x)) continue
    out.push(x)
    stack.push(...children(st, x))
  }
  return out
}

export function isDescendant (st, ancestor, ipk) {
  let n = st.nodes.get(ipk)
  const seen = new Set()
  while (n && n.parent && !seen.has(n.ipk)) {
    seen.add(n.ipk)
    if (n.parent === ancestor) return true
    n = st.nodes.get(n.parent)
  }
  return false
}

function confirmedInvited (st, ipk) {
  let c = 0
  for (const n of st.nodes.values()) if (n.parent === ipk && n.confirmed.size) c++
  return c
}

function falseReportCount (st, ipk) {
  let c = 0
  // an inviter's "not spam" does not count against the reporter until the owner
  // or an admin agrees with it (an inviter could otherwise silence reporters)
  for (const r of st.reports.values()) if (r.by === ipk && r.dismissed && r.dismissed.staff) c++
  return c
}

// the people above `target` who may judge reports about them: the inviter chain,
// up to (not past) the first admin or the owner, who judge everything anyway
export function inviterChain (st, target) {
  const out = []
  let n = st.nodes.get(target)
  const seen = new Set()
  while (n && n.parent && !seen.has(n.ipk)) {
    seen.add(n.ipk)
    if (isStaff(st, n.parent)) break
    out.push(n.parent)
    n = st.nodes.get(n.parent)
  }
  return out
}

// May `by` mark this report "not spam"?
//  - owner / admins: always (also to confirm an inviter's decision)
//  - an inviter above the reported member: only while the report is open, and
//    never again after the owner or an admin reopened it
export function mayDismiss (st, by, rep) {
  if (!rep || !isActive(st, by)) return false
  if (isStaff(st, by)) return !rep.dismissed || !rep.dismissed.staff
  if (rep.dismissed || rep.locked) return false
  return inviterChain(st, rep.target).includes(by)
}

// May `by` reopen a dismissed report? Owner and admins, for an inviter's decision;
// only the owner can reopen a decision made by staff.
export function mayReopen (st, by, rep) {
  if (!rep || !rep.dismissed || !isStaff(st, by) || !isActive(st, by)) return false
  return !rep.dismissed.staff || by === st.owner
}

// automatic policy: pure functions of the current counters
export function autoRevoked (st, ipk) {
  const n = st.nodes.get(ipk)
  if (!n || isStaff(st, ipk) || n.overrides.has('invite') || !st.policy.spamRevoke) return false
  return confirmedInvited(st, ipk) >= st.policy.spamRevoke
}

export function autoRemoved (st, ipk) {
  const n = st.nodes.get(ipk)
  if (!n || isStaff(st, ipk) || n.overrides.has('remove') || !st.policy.spamRemove) return false
  return confirmedInvited(st, ipk) >= st.policy.spamRemove
}

export function reportBlocked (st, ipk) {
  const n = st.nodes.get(ipk)
  if (!n || isStaff(st, ipk) || n.overrides.has('report') || !st.policy.falseReports) return false
  return falseReportCount(st, ipk) >= st.policy.falseReports
}

export function isBannedIn (st, ipk) {
  const n = st.nodes.get(ipk)
  if (!n || ipk === st.owner) return false
  return n.banned.size > 0 || autoRemoved(st, ipk)
}

export function isActive (st, ipk) {
  return st.nodes.has(ipk) && !isBannedIn(st, ipk)
}

export function canInvite (st, ipk) {
  if (!isActive(st, ipk)) return false
  if (isStaff(st, ipk)) return true
  const n = st.nodes.get(ipk)
  if (n.rights && n.rights.invite === false) return false
  return !autoRevoked(st, ipk)
}

export function inviteQuota (st, ipk) {
  if (isStaff(st, ipk)) return Infinity
  const n = st.nodes.get(ipk)
  const q = n && n.rights && n.rights.quota != null ? n.rights.quota : st.policy.quota
  return q === 0 ? Infinity : q
}

export function canReport (st, ipk) {
  return isActive(st, ipk) && !reportBlocked(st, ipk)
}

// May `by` prune / change rights of `target`?
export function hasAuthority (st, by, target) {
  if (!isActive(st, by) || !st.nodes.has(target) || target === st.owner || target === by) return false
  if (by === st.owner) return true
  if (isAdmin(st, target)) return false // only the owner can act on admins
  if (isAdmin(st, by)) return true
  return isDescendant(st, by, target) // inviters: only their own descendants
}

// who a prune by `by` of `target` would remove right now
export function pruneCandidates (st, by, target, branch, keep) {
  return hasAuthority(st, by, target) ? pruneSet(st, by, target, branch, keep) : []
}

function pruneSet (st, by, target, branch, keep) {
  const keepSet = new Set()
  for (const k of keep) for (const x of subtree(st, k)) keepSet.add(x)
  if (by !== st.owner) {
    for (const n of st.nodes.values()) if (n.role === 'admin') for (const x of subtree(st, n.ipk)) keepSet.add(x)
  }
  const base = branch ? subtree(st, target) : [target]
  return base.filter((x) => x === target ? !keep.includes(x) : !keepSet.has(x)).filter((x) => x !== st.owner)
}

function apply (st, r, id) {
  const b = r.b
  const by = b.by
  switch (b.t) {
    case 'invite': {
      if (!canInvite(st, by)) return false
      const group = b.grp != null
      // a group link is for the owner and admins only; a record from anyone else is ignored everywhere
      if (group && (!isStaff(st, by) || b.exp <= b.ts || b.exp - b.ts > GROUP_TTL.max)) return false
      const n = st.nodes.get(by)
      if (n.invitesMade >= inviteQuota(st, by)) return false
      n.invitesMade++
      st.notes.set(id, { id, by, ts: b.ts, exp: b.exp, mode: b.mode, topic: b.topic, kh: b.kh, ipub: b.ipub, key: r.k || null, used: null, usedTs: 0, cancelled: null, group, limit: group ? b.grp : 1, label: group && b.label ? b.label : '', uses: [] })
      return true
    }
    case 'cancel': {
      const note = st.notes.get(b.inv)
      if (!note || note.cancelled || (!note.group && note.used)) return false
      if (by !== note.by && !(isStaff(st, by) && isActive(st, by))) return false
      note.cancelled = by
      return true
    }
    case 'join': {
      const note = st.notes.get(b.inv)
      if (!note || note.used || note.cancelled || b.ts > note.exp || b.ts < note.ts) return false
      if (!isActive(st, note.by) || st.nodes.has(by)) return false
      // a group link counts its uses in the log: the first `limit` valid joins in log order get in, on every device
      if (note.group && ((note.limit && note.uses.length >= note.limit) || !isStaff(st, note.by))) return false
      if (!verifyRedeem(note.ipub, b.isig, st.room, b.inv, by)) return false
      if (note.group) note.uses.push(by)
      else note.used = by
      note.usedTs = b.ts
      addNode(st, by, note.by, b.ts, 'invite', b.nick || '', id).inv = b.inv
      return true
    }
    case 'adopt': {
      if (by !== st.owner || st.nodes.has(b.target)) return false
      addNode(st, b.target, st.owner, b.ts, 'legacy', b.nick || '', id)
      return true
    }
    case 'role': {
      if (by !== st.owner || !st.nodes.has(b.target) || b.target === st.owner) return false
      st.nodes.get(b.target).role = b.role
      return true
    }
    case 'rights': {
      if (!hasAuthority(st, by, b.target)) return false
      st.nodes.get(b.target).rights = { invite: b.invite, quota: b.quota ?? null }
      return true
    }
    case 'prune': {
      if (!hasAuthority(st, by, b.target)) return false
      const removed = pruneSet(st, by, b.target, b.branch, b.keep)
      // a spam prune confirms the target and the people the remover named (the ones
      // with an open report, as far as the remover could see)
      const named = new Set(b.confirm || [])
      const confirmed = b.spam ? removed.filter((x) => x === b.target || named.has(x)) : []
      for (const x of removed) st.nodes.get(x).banned.add(id)
      for (const x of confirmed) st.nodes.get(x).confirmed.add(id)
      st.prunes.set(id, { id, by, ts: b.ts, target: b.target, branch: b.branch, keep: b.keep, spam: b.spam, note: b.note || '', removed, confirmed, undone: null })
      return true
    }
    case 'unprune': {
      const p = st.prunes.get(b.prune)
      if (by !== st.owner || !p || p.undone) return false
      p.undone = { by, ts: b.ts }
      for (const x of p.removed) st.nodes.get(x).banned.delete(p.id)
      for (const x of p.confirmed) st.nodes.get(x).confirmed.delete(p.id)
      return true
    }
    case 'report': {
      const inner = openReport(st.reader, st.room, r, id)
      if (!inner) return false // sealed for other people
      const { by: rb, target } = inner
      if (!canReport(st, rb) || rb === target || !st.nodes.has(target)) return false
      for (const x of st.reports.values()) {
        if (x.by === rb && x.target === target && (x.uid || '') === inner.uid && !x.dismissed) return false // duplicate
      }
      st.reports.set(id, { id, by: rb, target, ts: b.ts, uid: inner.uid, text: inner.text, reason: inner.reason, dismissed: null, locked: false, overruled: null })
      return true
    }
    case 'dismiss': {
      const rep = st.reports.get(b.report)
      if (!mayDismiss(st, by, rep)) return false
      const staff = isStaff(st, by)
      // staff agreeing with an inviter's decision keeps the inviter's name on it
      rep.dismissed = { by, ts: b.ts, staff, ...(rep.dismissed ? { first: rep.dismissed.by } : {}) }
      return true
    }
    case 'reopen': {
      const rep = st.reports.get(b.report)
      if (!mayReopen(st, by, rep)) return false
      if (!rep.dismissed.staff) rep.overruled = { inviter: rep.dismissed.by, by, ts: b.ts }
      rep.dismissed = null
      rep.locked = true // from now on only the owner or an admin can dismiss it
      return true
    }
    case 'override': {
      if (by !== st.owner || !st.nodes.has(b.target)) return false
      st.nodes.get(b.target).overrides.add(b.what)
      return true
    }
    case 'policy': {
      if (by !== st.owner) return false
      st.policy = { quota: b.quota, spamRevoke: b.spamRevoke, spamRemove: b.spamRemove, falseReports: b.falseReports }
      return true
    }
  }
  return false
}

// open (not dismissed) reports about `ipk` that this device can read
export function openReportCount (st, ipk) {
  let c = 0
  for (const r of st.reports.values()) if (r.target === ipk && !r.dismissed) c++
  return c
}

// ------------------------------------------------------------ results
function finish (st) {
  st.banned = new Set()
  for (const n of st.nodes.values()) if (isBannedIn(st, n.ipk)) st.banned.add(n.ipk)
  st.admins = new Set([...st.nodes.values()].filter((n) => n.role === 'admin' && !st.banned.has(n.ipk)).map((n) => n.ipk))
  return st
}

// Per-member and per-branch moderation counters.
export function counters (st) {
  const per = new Map()
  for (const n of st.nodes.values()) {
    per.set(n.ipk, {
      reports: 0, // spam reports received (valid ones)
      reportsOpen: 0,
      reportsDismissed: 0,
      reportsMade: 0,
      falseReports: 0,
      dismissals: 0, // reports in their branch they marked "not spam"
      overruled: 0, // ... of which the owner or an admin reopened
      confirmed: n.confirmed.size > 0, // confirmed spammer
      removed: st.banned.has(n.ipk),
      spammersInvited: confirmedInvited(st, n.ipk),
      invitesMade: n.invitesMade,
      groupJoins: 0 // people who joined through this member's group links
    })
  }
  for (const n of st.nodes.values()) {
    const note = n.inv && st.notes.get(n.inv)
    const c = note && note.group ? per.get(n.parent) : null
    if (c) c.groupJoins++
  }
  for (const r of st.reports.values()) {
    const t = per.get(r.target)
    if (t) { t.reports++; if (r.dismissed) t.reportsDismissed++; else t.reportsOpen++ }
    const by = per.get(r.by)
    if (by) { by.reportsMade++; if (r.dismissed && r.dismissed.staff) by.falseReports++ }
    const d = r.dismissed
    if (d && !d.staff) { const x = per.get(d.by); if (x) x.dismissals++ }
    if (d && d.staff && d.first) { const x = per.get(d.first); if (x) x.dismissals++ }
    if (r.overruled) { const x = per.get(r.overruled.inviter); if (x) { x.dismissals++; x.overruled++ } }
  }
  // branch totals (the member plus everyone under them)
  const branch = new Map()
  const walk = (ipk, seen) => {
    if (branch.has(ipk)) return branch.get(ipk)
    const c = per.get(ipk)
    const tot = { size: 1, reports: c.reports, confirmed: c.confirmed ? 1 : 0, removed: c.removed ? 1 : 0 }
    seen.add(ipk)
    for (const k of children(st, ipk)) {
      if (seen.has(k)) continue
      const s = walk(k, seen)
      tot.size += s.size; tot.reports += s.reports; tot.confirmed += s.confirmed; tot.removed += s.removed
    }
    branch.set(ipk, tot)
    return tot
  }
  for (const ipk of per.keys()) walk(ipk, new Set())
  return { per, branch }
}

// Who gets an alert about a report on `target`: the owner, every admin, and the
// target's inviter chain up to the first admin (or the owner).
export function alertRecipients (st, target) {
  const out = new Set([st.owner, ...st.admins])
  let n = st.nodes.get(target)
  const seen = new Set()
  while (n && n.parent && !seen.has(n.ipk)) {
    seen.add(n.ipk)
    out.add(n.parent)
    if (isStaff(st, n.parent)) break
    n = st.nodes.get(n.parent)
  }
  return out
}

// Open reports this device should be alerted about.
export function alertsFor (st, me) {
  const out = []
  for (const r of st.reports.values()) {
    if (st.banned.has(r.target)) continue
    // staff also get inviters' "not spam" decisions to look over (agree or reopen)
    if (r.dismissed) {
      if (!r.dismissed.staff && isStaff(st, me) && isActive(st, me)) out.push(r)
      continue
    }
    if (alertRecipients(st, r.target).has(me)) out.push(r)
  }
  return out
}

// Automatic actions currently in force (derived, so every peer computes the same).
export function autoActions (st) {
  const out = []
  for (const n of st.nodes.values()) {
    const c = confirmedInvited(st, n.ipk)
    if (autoRemoved(st, n.ipk)) out.push({ kind: 'remove', target: n.ipk, count: c })
    else if (autoRevoked(st, n.ipk)) out.push({ kind: 'invite', target: n.ipk, count: c })
    if (reportBlocked(st, n.ipk)) out.push({ kind: 'report', target: n.ipk, count: falseReportCount(st, n.ipk) })
  }
  return out
}

// Invites a member can serve as a gate for right now.
export function activeNotes (st, now = Date.now()) {
  return [...st.notes.values()].filter((n) => !n.used && !n.cancelled && n.exp > now && n.key && isActive(st, n.by) && canInviteAt(st, n.by) &&
    (!n.group || (isStaff(st, n.by) && !noteFull(n))))
}

export function noteFull (n) {
  return !!n.group && n.limit > 0 && n.uses.length >= n.limit
}

function canInviteAt (st, ipk) {
  return canInvite(st, ipk)
}

// A plain, serialisable view for the UI.
// Owner and admins see the whole tree. A regular member only sees themselves
// and the people they invited (and those under them). The full signed log is
// still on every device; this is only what the app shows.
export function treeView (st, me, now = Date.now()) {
  const staff = isStaff(st, me)
  const { per, branch } = counters(st)
  const visible = new Set(staff ? st.nodes.keys() : subtree(st, me))
  const parentOfMe = st.nodes.get(me)?.parent || null
  const removedBy = new Map()
  for (const p of st.prunes.values()) {
    if (p.undone) continue
    for (const x of p.removed) {
      if (!removedBy.has(x)) removedBy.set(x, [])
      removedBy.get(x).push({ prune: p.id, by: p.by, ts: p.ts, spam: p.spam, branch: p.branch, target: p.target })
    }
  }
  const nodes = [...st.nodes.values()].filter((n) => visible.has(n.ipk)).map((n) => ({
    ipk: n.ipk,
    parent: n.parent,
    nick: n.nick,
    via: n.via,
    inv: n.inv || null,
    viaGroup: !!(n.inv && st.notes.get(n.inv) && st.notes.get(n.inv).group),
    viaGroupLabel: (n.inv && st.notes.get(n.inv) && st.notes.get(n.inv).group && st.notes.get(n.inv).label) || '',
    ts: n.ts,
    role: n.role,
    banned: st.banned.has(n.ipk),
    removedBy: removedBy.get(n.ipk) || [],
    autoRemoved: autoRemoved(st, n.ipk),
    autoRevoked: autoRevoked(st, n.ipk),
    reportBlocked: reportBlocked(st, n.ipk),
    canInvite: canInvite(st, n.ipk),
    quota: inviteQuota(st, n.ipk) === Infinity ? 0 : inviteQuota(st, n.ipk),
    invitesMade: n.invitesMade,
    rightsRevoked: !!(n.rights && n.rights.invite === false),
    overrides: [...n.overrides],
    canAct: hasAuthority(st, me, n.ipk),
    // counters are for the owner and admins
    counts: staff ? per.get(n.ipk) : null,
    branch: staff ? branch.get(n.ipk) : null
  }))
  const prunes = [...st.prunes.values()]
    .filter((p) => staff || visible.has(p.by) || p.removed.some((x) => visible.has(x)))
    .map((p) => ({ ...p, removed: [...p.removed], confirmed: [...p.confirmed] }))
  const invites = [...st.notes.values()].filter((n) => n.by === me || staff).map((n) => ({
    id: n.id, by: n.by, ts: n.ts, exp: n.exp, mode: n.mode,
    group: n.group, limit: n.group ? n.limit : 1, label: n.group ? n.label || '' : '',
    status: n.cancelled ? 'cancelled' : n.used ? 'used' : noteFull(n) ? 'full' : n.exp <= now ? 'expired' : 'open',
    usedBy: n.used,
    uses: [...n.uses],
    // the creator and the owner / admins can revoke it, while it is still usable
    canRevoke: isActive(st, me) && (me === n.by || isStaff(st, me)) && !n.cancelled && (n.group || !n.used)
  }))
  const reports = [...st.reports.values()].filter((r) => staff || r.by === me || alertRecipients(st, r.target).has(me))
    .map((r) => ({
      ...r,
      canDismiss: mayDismiss(st, me, r),
      canReopen: mayReopen(st, me, r),
      review: !!(r.dismissed && !r.dismissed.staff) // an inviter's decision nobody senior has confirmed yet
    }))
  // names for people mentioned in the reports this device can read, who may not
  // be in the tree it is allowed to show (a judge sees the reporter's name)
  const names = {}
  for (const r of reports) {
    for (const k of [r.by, r.target, r.dismissed && r.dismissed.by, r.dismissed && r.dismissed.first, r.overruled && r.overruled.by, r.overruled && r.overruled.inviter]) {
      if (k && st.nodes.has(k)) names[k] = st.nodes.get(k).nick || ''
    }
  }
  return {
    room: st.room,
    owner: st.owner,
    me,
    myRole: me === st.owner ? 'owner' : isAdmin(st, me) ? 'admin' : st.nodes.has(me) ? 'member' : 'unknown',
    canInvite: canInvite(st, me),
    canReport: canReport(st, me),
    // -1 = no limit (the view crosses JSON, which has no Infinity)
    invitesLeft: inviteQuota(st, me) === Infinity ? -1 : Math.max(0, inviteQuota(st, me) - (st.nodes.get(me)?.invitesMade || 0)),
    policy: { ...st.policy },
    nodes,
    prunes,
    invites,
    reports,
    names,
    alerts: alertsFor(st, me).map((r) => r.id),
    auto: autoActions(st).filter((a) => staff || visible.has(a.target)),
    log: st.log.filter((e) => staff || visible.has(e.by) || (e.target && visible.has(e.target)))
      .slice(-300).map((e) => {
        const out = { id: e.id, t: e.t, by: e.by, ts: e.ts, target: e.target }
        if (e.t === 'invite' && e.grp != null) out.group = { limit: e.grp, ...(e.rec && e.rec.label ? { label: e.rec.label } : {}) }
        // which group link a member joined through
        if (e.t === 'join' && e.inv) { const note = st.notes.get(e.inv); if (note && note.group) out.group = { id: note.id, by: note.by, limit: note.limit, ...(note.label ? { label: note.label } : {}) } }
        return out
      }),
    recordCount: st.log.length,
    invitedBy: (!staff && parentOfMe)
      ? { ipk: parentOfMe, nick: st.nodes.get(parentOfMe)?.nick || '' }
      : null
  }
}

// ------------------------------------------------------------ notices
// Signed, connection-delivered notices (never stored in the shared log, since
// they carry the hidden room key).
const D_REKEY = b4a.from('pearup/v4/rekey')
const D_UPGRADE = b4a.from('pearup/v4/upgrade')

function signWith (identity, domain, obj) {
  const sig = b4a.allocUnsafe(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, b4a.concat([domain, b4a.from(canonical(obj))]), identity.secretKey)
  return b4a.toString(sig, 'hex')
}

function verifyWith (signer, sigHex, domain, obj) {
  if (!IDENT_RE.test(signer || '') || !SIG_RE.test(sigHex || '')) return false
  try {
    return sodium.crypto_sign_verify_detached(b4a.from(sigHex, 'hex'), b4a.concat([domain, b4a.from(canonical(obj))]), b4a.from(signer, 'hex'))
  } catch {
    return false
  }
}

// n = { v: 4, room, epoch, key, by, ts, why: pruneId | '' }
export function signRekey (identity, n) { return signWith(identity, D_REKEY, n) }
export function verifyRekey (n, sig) { return !!n && verifyWith(n.by, sig, D_REKEY, n) }

// May `by` move the room to a new key? The owner and admins always may; anyone
// else only right after a prune they made (`why`) that is still in force.
export function mayRekey (st, by, why) {
  if (!st || !isActive(st, by)) return false
  if (isStaff(st, by)) return true
  const p = why ? st.prunes.get(why) : null
  return !!p && p.by === by && !p.undone
}

// n = { oldId, room, key, owner, ts, gid }
export function signUpgrade (identity, n) { return signWith(identity, D_UPGRADE, n) }
export function verifyUpgrade (n, sig) { return !!n && verifyWith(n.owner, sig, D_UPGRADE, n) }

// Digest of the record set, so two peers can tell cheaply whether to sync.
export function recordsDigest (ids) {
  return b4a.toString(crypto.hash(b4a.from([...ids].sort().join(','))), 'hex')
}

// ------------------------------------------------------------ invite links
// pearup://join/word-...-word?t=<ticket>: the ticket is the inviter's signed
// note (without its proof key), so the joiner can check it before connecting.
export function encodeTicket (note) {
  return b4a.toString(b4a.from(JSON.stringify({ b: note.b, s: note.s })), 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function decodeTicket (text) {
  try {
    const b64 = String(text).replace(/-/g, '+').replace(/_/g, '/')
    const rec = cleanRecord(JSON.parse(b4a.toString(b4a.from(b64, 'base64'))))
    if (!rec || rec.b.t !== 'invite' || !verifyRecord(rec)) return null
    return rec
  } catch {
    return null
  }
}
