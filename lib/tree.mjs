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

export const TREE_VERSION = 5
const MIN_TREE_VERSION = 4
export const MAX_PARENTS = 4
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
const MAX_VOTERS_BOUND = 10 // most voters per level the owner can allow
export const DEFAULT_POLICY = Object.freeze({
  quota: 10, // invites per member (0 = unlimited); owner and admins have no quota
  // The three fields below were the fixed limits before trust points. They stay in
  // the signed policy record so older logs still read, but trust points decide now.
  spamRevoke: 2,
  spamRemove: 5,
  falseReports: 3
})

// Trust points. Every member starts with `start`. They are worked out from the
// signed log in log order, so every device gets the same numbers.
// The room owner is never scored: no change from any source ever applies to them.
// `start` and `voteWeightMax` are fixed; the rest are the defaults of the owner's
// report settings (a signed 'rules' record changes them from that point in the log on).
export const POINTS = Object.freeze({
  start: 100,
  stake: 5, // filing a report stakes this; back plus `bonus` when it is confirmed
  bonus: 5,
  appeal: 10, // the first appeal ...
  appealStep: 10, // ... and each further appeal costs this much more than the one before
  overturned: 15, // a judge whose verdict a higher judge overturns
  spammerInvited: 30, // the inviter of a member removed for spam
  noInvites: 50, // under this a member can't make invites
  flag: 20, // under this a member is flagged for the owner and admins
  minReport: 5, // the least points a member needs to report (never less than the stake)
  voters: 5, // peers per level who may vote
  votesToSkip: 3, // weighted peer votes that move a report up one level
  voteWeightMax: 1.5, // a vote weighs points / 100, at most this
  openReports: 5, // reports one member can have waiting at the same time
  adminInvites: 0 // 1 = admins can also give more invites or reset them (owner setting, off by default)
})

// The settings the owner can change, with their allowed range [min, max].
export const RULE_BOUNDS = Object.freeze({
  stake: [0, 50],
  bonus: [0, 50],
  appeal: [0, 100],
  appealStep: [0, 100],
  overturned: [0, 100],
  spammerInvited: [0, 100],
  noInvites: [0, 100],
  flag: [0, 100],
  minReport: [0, 100],
  voters: [0, MAX_VOTERS_BOUND],
  votesToSkip: [1, 10],
  openReports: [1, 50],
  adminInvites: [0, 1]
})
export const EXTRA_INVITES_MAX = 1000 // most extra invites a member can hold on top of the quota
export const GIVE_INVITES_MAX = 100 // most one 'give more invites' record can add
export const RULE_KEYS = Object.keys(RULE_BOUNDS)
export const QUOTA_MAX = 1000
export const DEFAULT_RULES = Object.freeze(Object.fromEntries(RULE_KEYS.map((k) => [k, POINTS[k]])))

// Clamp owner input to the allowed ranges (missing or odd values keep `from`).
export function cleanRules (input, from = DEFAULT_RULES, quota = DEFAULT_POLICY.quota) {
  const out = {}
  const src = isObj(input) ? input : {}
  for (const k of RULE_KEYS) {
    const [lo, hi] = RULE_BOUNDS[k]
    const x = Math.floor(Number(src[k]))
    out[k] = Number.isFinite(x) ? Math.max(lo, Math.min(hi, x)) : from[k]
  }
  const q = Math.floor(Number(src.quota))
  out.quota = Number.isFinite(q) ? Math.max(0, Math.min(QUOTA_MAX, q)) : quota
  return out
}

const D_REC = b4a.from('pearup/v4/record')
const D_RID = 'pearup/v4/rid'
const D_TAG = b4a.from('pearup/v4/redeem')
const D_ROOM_TOPIC = 'pearup/v4/room-topic'
const D_ROOM_SECRET = 'pearup/v4/room-secret'
const D_REPORT_INNER = b4a.from('pearup/v4/report-inner')
const MAX_BOXES = 48 // the people who may read a report (judges, voters, the reporter)
const MAX_LEVELS = 16 // inviter levels a report can climb before it reaches the owner and admins
const MAX_VOTERS = MAX_VOTERS_BOUND // peers per level a report record can name
const MAX_SEALED = 2400 // the sealed report text (base64)
const D_JUDGE = 'pearup/v4/judge'
const D_VOTER = 'pearup/v4/voter'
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
  const b = { ...body, v: body.v != null ? body.v : TREE_VERSION, by: identity.id }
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
  if (!isInt(x.v, MIN_TREE_VERSION, TREE_VERSION) || !ROOM_RE.test(x.room) || !IDENT_RE.test(x.by) || !isNum(x.ts) || !isStr(x.t, 12, 1)) return null
  const b = { v: x.v, t: x.t, room: x.room, by: x.by, ts: x.ts }
  if (x.p != null) {
    if (x.v < 5 || x.t === 'genesis' || !Array.isArray(x.p) || x.p.length < 1 || x.p.length > MAX_PARENTS || !x.p.every((k) => RID_RE.test(k))) return null
    b.p = [...new Set(x.p)].sort()
  }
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
      case 'invgive': ident('target'); int('n', 1, GIVE_INVITES_MAX); break
      case 'invreset': ident('target'); break
      case 'report':
        // sealed, readable only by the people who judge it (see makeReport)
        if (!Array.isArray(x.boxes) || x.boxes.length < 1 || x.boxes.length > MAX_BOXES || !x.boxes.every((k) => isStr(k, MAX_BOX_LEN, 8) && BASE64_RE.test(k))) return null
        b.boxes = x.boxes
        if (x.n != null) {
          // a report with trust points: signed by the reporter, with salted hashes of who may judge or vote.
          // On v5 the owner can always rule regardless of `sl`; `sl` still gates admins so a reported admin cannot rule on themselves.
          if (!HEX(32).test(x.n) || !isStr(x.c, MAX_SEALED, 8) || !BASE64_RE.test(x.c)) return null
          const hashes = (a, max) => Array.isArray(a) && a.length <= max && a.every((k) => IDENT_RE.test(k))
          if (!hashes(x.sl, MAX_BOXES) || !hashes(x.jl, MAX_LEVELS) || !Array.isArray(x.vl) || x.vl.length !== x.jl.length || !x.vl.every((l) => hashes(l, MAX_VOTERS))) return null
          b.n = x.n; b.c = x.c; b.sl = x.sl; b.jl = x.jl; b.vl = x.vl
        }
        break
      case 'dismiss': rid('report'); break
      case 'reopen': rid('report'); break
      case 'verdict':
        rid('report')
        // the decision ('v' is taken by the record version)
        if (x.vd !== 'confirm' && x.vd !== 'dismiss') return null
        b.vd = x.vd
        int('l', 0, MAX_LEVELS)
        if (!HEX(32).test(x.s)) return null
        b.s = x.s
        break
      case 'appeal': rid('report'); break
      case 'vote':
        rid('report')
        int('l', 0, MAX_LEVELS)
        if (!HEX(32).test(x.s)) return null
        b.s = x.s
        break
      case 'override':
        ident('target')
        if (!['invite', 'remove', 'report'].includes(x.what)) return null
        b.what = x.what
        break
      case 'rules':
        int('quota', 0, QUOTA_MAX)
        for (const k of RULE_KEYS) int(k, RULE_BOUNDS[k][0], RULE_BOUNDS[k][1])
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
// Current DAG head record IDs (tips with no children yet), up to MAX_PARENTS.
export function logHeads (records, room) {
  const byId = new Map()
  const cited = new Set()
  for (const r of records || []) {
    if (!r || !r.b || (room && r.b.room !== room)) continue
    const id = recordId(r.b)
    byId.set(id, r)
    if (Array.isArray(r.b.p)) for (const pid of r.b.p) cited.add(pid)
  }
  const heads = [...byId.entries()]
    .filter(([id]) => !cited.has(id))
    .sort((a, b) => (b[1].b.ts - a[1].b.ts) || (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
    .slice(0, MAX_PARENTS)
    .map(([id]) => id)
  return heads.sort()
}

function cleanParents (p) {
  if (!Array.isArray(p) || !p.length) return null
  const out = [...new Set(p.filter((k) => RID_RE.test(k)))].sort().slice(0, MAX_PARENTS)
  return out.length ? out : null
}

export function makeInviteNote (identity, room, inviteKeys, { mode = 'standard', ttl, ts = Date.now(), group = null, label = '', p = null } = {}) {
  const isGroup = group !== null && group !== undefined
  const lim = isGroup ? GROUP_TTL : INVITE_TTL[mode === 'high' ? 'high' : 'standard']
  const life = Math.min(Math.max(60e3, ttl || lim.def), lim.max)
  const k = b4a.toString(inviteKeys.secret, 'hex')
  const rec = signRecord(identity, {
    t: 'invite', room, ts, topic: b4a.toString(inviteKeys.topic, 'hex'), kh: keyHash(k), ipub: b4a.toString(inviteKeyPair(inviteKeys.sign).publicKey, 'hex'), exp: ts + life, mode: mode === 'high' ? 'high' : 'standard',
    ...(isGroup ? { grp: Math.max(0, Math.min(GROUP_MAX_USES, Math.floor(Number(group)) || 0)) } : {}),
    ...(isGroup && cleanGroupLabel(label) ? { label: cleanGroupLabel(label) } : {}),
    ...(cleanParents(p) ? { p: cleanParents(p) } : {})
  })
  rec.k = k
  return rec
}

// `note` is the invite record or its id; `inviteKeys` = deriveInviteKeys(words)
export function makeJoin (identity, room, note, inviteKeys, { nick = '', ts = Date.now(), p = null } = {}) {
  const inv = typeof note === 'string' ? note : recordId(note.b)
  const parents = cleanParents(p || [inv])
  return signRecord(identity, { t: 'join', room, ts, inv, isig: redeemSig(inviteKeys.sign, room, inv, identity.id), ...(nick ? { nick: cleanText(nick, 32) } : {}), ...(parents ? { p: parents } : {}) })
}

export function makeRecord (identity, room, t, fields = {}, ts = Date.now()) {
  const f = { ...fields }
  if (f.p != null) {
    const parents = cleanParents(f.p)
    if (parents) f.p = parents
    else delete f.p
  }
  return signRecord(identity, { t, room, ts, ...f })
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

// The report format from 0.4.0 (no trust points), kept so older logs still read.
// Builds the sealed report record, or null when there is nobody to read it.
// f = { target, uid?, text?, reason? }
export function makeLegacyReport (identity, st, f, ts = Date.now()) {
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
function openLegacyReport (reader, room, rec, id) {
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

// ------------------------------------------------------------ reports with trust points
// Points have to come out the same on every device, so the parts of a report
// that move points are public: the reporter signs the record, and verdicts,
// appeals and votes are signed by whoever makes them. What stays sealed is who
// and what was reported:
//   c     = the report itself ({ t: target, u: message id, x: excerpt, w: reason }),
//           encrypted with a random key k
//   boxes = crypto_box_seal(reader's key, { k, r: role, l: level, s: salt }), one per
//           reader: the owner and admins ('s'), the inviters above the reported member
//           ('j', one per level, closest first), a few peers per level who may vote
//           ('v') and the reporter ('r')
//   sl / jl / vl = H(n, reader, salt) for the staff, the judge of each level and the
//           voters of each level. A verdict or vote shows its salt, so every device
//           can check that it came from someone the report named, without the
//           list giving away who the others are, or who was reported.
const hashOf = (domain, n, ipk, salt) => b4a.toString(crypto.hash(b4a.from(domain + '|' + n + '|' + ipk + '|' + salt)), 'hex')
const rand = (n) => b4a.toString(crypto.randomBytes(n), 'hex')

function depthOf (st, ipk) {
  let d = 0
  let n = st.nodes.get(ipk)
  const seen = new Set()
  while (n && n.parent && !seen.has(n.ipk)) { seen.add(n.ipk); d++; n = st.nodes.get(n.parent) }
  return d
}

function shuffle (a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomBytes(1)[0] % (i + 1)
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

// Who may judge and vote on a report about `target` filed by `reporter`, right now.
//  levels[i] = { judge, voters }: the inviters above the target, closest first, up to
//  (not including) the first admin or the owner. The reporter never judges their own
//  report. Voters at a level are active members at the same depth in the tree as that
//  level's judge, outside the branch the target is in (the branch of the topmost
//  inviter in the chain), so a branch can't vote its own spammers through.
export function reportPanel (st, target, reporter) {
  const chain = inviterChain(st, target)
  const top = chain.length ? chain[chain.length - 1] : null
  const branch = new Set(top ? subtree(st, top) : [])
  const levels = []
  for (const judge of chain) {
    if (judge === reporter || !isActive(st, judge)) continue
    const d = depthOf(st, judge)
    const voters = [...st.nodes.values()]
      .map((n) => n.ipk)
      .filter((x) => x !== reporter && x !== target && !chain.includes(x) && !branch.has(x) && !isStaff(st, x) && isActive(st, x) && depthOf(st, x) === d)
    levels.push({ judge, voters })
  }
  const staff = [st.owner, ...st.admins].filter((x) => x !== target && x !== reporter && isActive(st, x))
  return { levels, staff }
}

// Builds the report record, or null when nobody could judge it.
// f = { target, uid?, text?, reason? }
export function makeReport (identity, st, f, ts = Date.now()) {
  const target = f.target
  if (!st.nodes.has(target) || target === identity.id || target === st.owner) return null
  const { levels, staff } = reportPanel(st, target, identity.id)
  if (!levels.length && !staff.length) return null
  const n = rand(16)
  const k = crypto.randomBytes(32)
  const content = b4a.from(JSON.stringify({ t: target, u: cleanText(f.uid || '', 40), x: cleanText(f.text || '', 200), w: cleanText(f.reason || 'spam', 120) }))
  const nonce = crypto.randomBytes(sodium.crypto_secretbox_NONCEBYTES)
  const sealed = b4a.allocUnsafe(content.length + sodium.crypto_secretbox_MACBYTES)
  sodium.crypto_secretbox_easy(sealed, content, nonce, k)
  const readers = [] // [ipk, role, level, salt]
  const sl = []
  const jl = []
  const vl = []
  for (const x of staff) { const salt = rand(16); readers.push([x, 's', 0, salt]); sl.push(hashOf(D_JUDGE, n, x, salt)) }
  levels.forEach((lv, i) => {
    const salt = rand(16)
    readers.push([lv.judge, 'j', i, salt])
    jl.push(hashOf(D_JUDGE, n, lv.judge, salt))
    const hs = []
    for (const v of shuffle(lv.voters.slice()).slice(0, st.rules.voters)) {
      const vs = rand(16)
      readers.push([v, 'v', i, vs])
      hs.push(hashOf(D_VOTER, n, v, vs))
    }
    vl.push(hs.sort())
  })
  readers.push([identity.id, 'r', 0, rand(16)])
  if (readers.length > MAX_BOXES) {
    // too many people: drop voters first (the judges and the reporter always read it)
    const extra = readers.length - MAX_BOXES
    let dropped = 0
    for (let i = readers.length - 1; i >= 0 && dropped < extra; i--) {
      if (readers[i][1] !== 'v') continue
      const [v, , l, vs] = readers[i]
      vl[l] = vl[l].filter((h) => h !== hashOf(D_VOTER, n, v, vs))
      readers.splice(i, 1)
      dropped++
    }
    if (readers.length > MAX_BOXES) return null
  }
  const boxes = []
  const kh = b4a.toString(k, 'hex')
  for (const [x, role, l, salt] of readers) {
    try {
      const pk = b4a.allocUnsafe(sodium.crypto_box_PUBLICKEYBYTES)
      sodium.crypto_sign_ed25519_pk_to_curve25519(pk, b4a.from(x, 'hex'))
      const inner = b4a.from(JSON.stringify({ k: kh, r: role, l, s: salt }))
      const c = b4a.allocUnsafe(inner.length + sodium.crypto_box_SEALBYTES)
      sodium.crypto_box_seal(c, inner, pk)
      boxes.push(b4a.toString(c, 'base64'))
    } catch {}
  }
  const parents = cleanParents(f.p)
  return signRecord(identity, {
    t: 'report', room: st.room, ts, n, c: b4a.toString(b4a.concat([nonce, sealed]), 'base64'),
    sl: sl.sort(), jl, vl, boxes: shuffle(boxes),
    ...(parents ? { p: parents } : {})
  })
}

// Open a report for `reader`: what it says and the reader's own part in it, or null.
function openReport (reader, room, rec, id) {
  if (!reader || !reader.secretKey) return null
  const ck = 'p/' + reader.id + '/' + id
  if (openCache.has(ck)) return openCache.get(ck)
  let out = null
  const { pk, sk } = curveOf(reader)
  const b = rec.b
  for (const box of b.boxes || []) {
    try {
      const c = b4a.from(box, 'base64')
      if (c.length <= sodium.crypto_box_SEALBYTES) continue
      const m = b4a.allocUnsafe(c.length - sodium.crypto_box_SEALBYTES)
      if (!sodium.crypto_box_seal_open(m, c, pk, sk)) continue
      const j = JSON.parse(b4a.toString(m))
      if (!isObj(j) || !IDENT_RE.test(j.k) || !['s', 'j', 'v', 'r'].includes(j.r) || !isInt(j.l, 0, MAX_LEVELS) || !HEX(32).test(j.s)) continue
      const all = b4a.from(b.c, 'base64')
      const nb = sodium.crypto_secretbox_NONCEBYTES
      if (all.length <= nb + sodium.crypto_secretbox_MACBYTES) continue
      const plain = b4a.allocUnsafe(all.length - nb - sodium.crypto_secretbox_MACBYTES)
      if (!sodium.crypto_secretbox_open_easy(plain, all.subarray(nb), all.subarray(0, nb), b4a.from(j.k, 'hex'))) continue
      const f = JSON.parse(b4a.toString(plain))
      if (!isObj(f) || !IDENT_RE.test(f.t) || !isStr(f.u, 40) || !isStr(f.x, 200) || !isStr(f.w, 120)) continue
      // the reader's part only counts when the public lists really name them
      let role = j.r
      if (role === 's' && !(b.sl || []).includes(hashOf(D_JUDGE, b.n, reader.id, j.s))) role = null
      if (role === 'j' && b.jl[j.l] !== hashOf(D_JUDGE, b.n, reader.id, j.s)) role = null
      if (role === 'v' && !(b.vl[j.l] || []).includes(hashOf(D_VOTER, b.n, reader.id, j.s))) role = null
      if (role === 'r' && b.by !== reader.id) role = null
      out = { target: f.t, uid: f.u, text: f.x, reason: f.w, mine: role ? { role, l: j.l, s: j.s } : null }
      break
    } catch {}
  }
  if (openCache.size > 4000) openCache.delete(openCache.keys().next().value)
  openCache.set(ck, out)
  return out
}

// ------------------------------------------------------------ evaluation
const cmpRec = (a, b) => a.r.b.ts - b.r.b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

// Topological sort of the record DAG (parent hashes `p` before children),
// breaking ties between concurrent records by (ts, id). Also returns the
// transitive ancestor set for every record id.
function sortRecords (recs, owner = null) {
  const items = []
  const byId = new Map()
  for (const r of recs) {
    const id = recordId(r.b)
    if (byId.has(id)) continue
    const item = { r, id }
    byId.set(id, item)
    items.push(item)
  }
  const genesis = items.filter((x) => x.r.b.t === 'genesis').sort(cmpRec)
  const rest = items.filter((x) => x.r.b.t !== 'genesis')

  const parents = new Map()
  const children = new Map()
  const indeg = new Map()
  for (const x of rest) {
    const ps = (x.r.b.p || []).filter((pid) => byId.has(pid) && pid !== x.id && byId.get(pid).r.b.t !== 'genesis')
    parents.set(x.id, ps)
    indeg.set(x.id, ps.length)
    for (const pid of ps) {
      if (!children.has(pid)) children.set(pid, [])
      children.get(pid).push(x)
    }
  }

  // First Kahn pass to compute pure DAG ancestors
  const ready0 = rest.filter((x) => indeg.get(x.id) === 0).sort(cmpRec)
  const deg0 = new Map(indeg)
  const order0 = []
  while (ready0.length) {
    const cur = ready0.shift()
    order0.push(cur)
    for (const ch of children.get(cur.id) || []) {
      const d = deg0.get(ch.id) - 1
      deg0.set(ch.id, d)
      if (d === 0) {
        let i = 0
        while (i < ready0.length && cmpRec(ready0[i], ch) < 0) i++
        ready0.splice(i, 0, ch)
      }
    }
  }
  const ancestors = new Map()
  for (const g of genesis) ancestors.set(g.id, new Set([g.id]))
  for (const x of order0) {
    const anc = new Set([x.id])
    for (const pid of (x.r.b.p || [])) {
      if (ancestors.has(pid)) for (const a of ancestors.get(pid)) anc.add(a)
    }
    ancestors.set(x.id, anc)
  }

  // Protect owner v5 `rules` records from backdating: any v5 non-rules record
  // that is NOT an ancestor of an owner's causal `rules` record is ordered after it.
  const rulesRecs = owner ? order0.filter((x) => x.r.b.t === 'rules' && x.r.b.by === owner && x.r.b.v >= 5 && x.r.b.p && x.r.b.p.length) : []
  if (!rulesRecs.length) return { sorted: [...genesis, ...order0], ancestors }

  const extraChildren = new Map()
  const deg1 = new Map(indeg)
  for (const u of rulesRecs) {
    const uAnc = ancestors.get(u.id)
    for (const x of order0) {
      if (x.id === u.id || x.r.b.t === 'rules' || x.r.b.v < 5) continue
      if (!uAnc.has(x.id)) {
        if (!extraChildren.has(u.id)) extraChildren.set(u.id, [])
        extraChildren.get(u.id).push(x)
        deg1.set(x.id, deg1.get(x.id) + 1)
      }
    }
  }
  const ready1 = rest.filter((x) => deg1.get(x.id) === 0).sort(cmpRec)
  const order1 = []
  while (ready1.length) {
    const cur = ready1.shift()
    order1.push(cur)
    for (const ch of [...(children.get(cur.id) || []), ...(extraChildren.get(cur.id) || [])]) {
      const d = deg1.get(ch.id) - 1
      deg1.set(ch.id, d)
      if (d === 0) {
        let i = 0
        while (i < ready1.length && cmpRec(ready1[i], ch) < 0) i++
        ready1.splice(i, 0, ch)
      }
    }
  }
  return { sorted: [...genesis, ...order1], ancestors }
}

// records: iterable of accepted records for ONE room.
// opts.room: the room id; opts.owner: pinned owner identity (optional);
// opts.reader: this device's identity (with its secret key), needed to open the
// sealed spam reports meant for it. Everything else is the same on every device;
// reports are the one thing each device only sees as far as it is a judge.
// Causal revocation barrier: returns true if `id` by `by` is blocked by a
// causal (v5 with `p`) revocation/demotion/prune that did not include `id`
// in its ancestors (unless a later re-grant descends from that revocation and
// precedes `id`).
function blockedByRevocation (st, r, id) {
  const b = r.b
  const by = b.by
  const anc = st.ancestors
  if (!anc || by === st.owner || b.t === 'join') return false
  const myAnc = anc.get(id) || new Set([id])

  const checkBarrier = (revList, regrantList) => {
    for (const vId of revList) {
      const vAnc = anc.get(vId)
      if (vAnc && vAnc.has(id)) continue // causally before the revocation
      // Allowed only if a re-grant descends from vId AND precedes this record
      const regranted = regrantList.some((gId) => {
        const gAnc = anc.get(gId)
        return gAnc && gAnc.has(vId) && myAnc.has(gId)
      })
      if (!regranted) return true
    }
    return false
  }

  // 1. Pruned (removed) members cannot backdate any non-join action
  const prunes = st.causalPrunes.get(by)
  if (prunes && prunes.length && checkBarrier(prunes, st.causalUnprunes.get(by) || [])) return true

  // 2. Invite-rights revocation blocks backdated invites (unless old v4 invite already redeemed by an ancestored join)
  if (b.t === 'invite') {
    const rev = st.causalInviteRevokes.get(by)
    if (rev && rev.length) {
      const redeemedBefore = b.v === 4 && st.v4RedeemedInvites.has(id)
      if (!redeemedBefore && checkBarrier(rev, st.causalInviteGrants.get(by) || [])) return true
    }
  }

  // 3. Admin demotion blocks backdated admin/staff actions (group links, prune/rights on non-descendants,
  //    invgive/invreset, staff-level verdicts, cancelling others' invites)
  const demotes = st.causalDemotes.get(by)
  if (demotes && demotes.length) {
    const isAdminAct =
      (b.t === 'invite' && b.grp != null) ||
      b.t === 'invgive' || b.t === 'invreset' ||
      (b.t === 'verdict' && st.reports.get(b.report) && b.l === st.reports.get(b.report).L) ||
      (b.t === 'cancel' && st.notes.get(b.inv) && st.notes.get(b.inv).by !== by) ||
      ((b.t === 'prune' || b.t === 'rights') && b.target && st.nodes.has(b.target) && !subtree(st, by).includes(b.target))
    if (isAdminAct && checkBarrier(demotes, st.causalPromotes.get(by) || [])) return true
  }
  return false
}

export function evaluateTree (records, { room, owner = null, reader = null } = {}) {
  const roomRecs = [...records].filter((r) => r && r.b && r.b.room === room)
  const gRec = roomRecs.find((r) => r.b.t === 'genesis' && roomIdFor(r.b.by, r.b.nonce) === room && (!owner || r.b.by === owner))
  const resolvedOwner = gRec ? gRec.b.by : owner
  const { sorted: all, ancestors } = sortRecords(roomRecs, resolvedOwner)
  const st = {
    room,
    owner: null,
    genesis: null,
    genesisVersion: gRec ? gRec.b.v : 4,
    name: '',
    nodes: new Map(), // ipk -> node
    notes: new Map(), // invite id -> note
    prunes: new Map(), // prune id -> prune
    reports: new Map(), // report id -> report
    ledger: [], // every change of points: { ipk, d, why, ts, ref }
    policy: { ...DEFAULT_POLICY },
    rules: { ...DEFAULT_RULES }, // the owner's report settings, as of the record being applied
    reader,
    ancestors,
    causalInviteRevokes: new Map(),
    causalInviteGrants: new Map(),
    causalDemotes: new Map(),
    causalPromotes: new Map(),
    causalPrunes: new Map(),
    causalUnprunes: new Map(),
    v4RedeemedInvites: new Set(),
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

  // Pre-scan causal (v5 with `p`) revocations/demotions/prunes authored by the owner or admins
  // (validated by authority when applied; pre-scanning lets us block backdated records sorted earlier).
  const pushMap = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v) }
  for (const { r, id } of all) {
    if (r.b.t === 'join' && r.b.v === 4) st.v4RedeemedInvites.add(r.b.inv)
    if (r.b.v < 5 || !r.b.p || !r.b.p.length) continue
    if (r.b.t === 'rights' && r.b.invite === false && r.b.by === st.owner) pushMap(st.causalInviteRevokes, r.b.target, id)
    if (r.b.t === 'rights' && r.b.invite === true && r.b.by === st.owner) pushMap(st.causalInviteGrants, r.b.target, id)
    if (r.b.t === 'role' && r.b.role === 'member' && r.b.by === st.owner) pushMap(st.causalDemotes, r.b.target, id)
    if (r.b.t === 'role' && r.b.role === 'admin' && r.b.by === st.owner) pushMap(st.causalPromotes, r.b.target, id)
    if (r.b.t === 'prune' && r.b.by === st.owner) pushMap(st.causalPrunes, r.b.target, id)
    if (r.b.t === 'unprune' && r.b.by === st.owner) {
      const pr = all.find((x) => x.id === r.b.prune && x.r.b.t === 'prune')
      if (pr) pushMap(st.causalUnprunes, pr.r.b.target, id)
    }
  }

  const runPass = (extraRevokes, extraGrants, extraPrunes) => {
    if (extraRevokes) for (const [k, list] of extraRevokes) for (const v of list) pushMap(st.causalInviteRevokes, k, v)
    if (extraGrants) for (const [k, list] of extraGrants) for (const v of list) pushMap(st.causalInviteGrants, k, v)
    if (extraPrunes) for (const [k, list] of extraPrunes) for (const v of list) pushMap(st.causalPrunes, k, v)
    const foundRev = new Map(), foundGrant = new Map(), foundPrune = new Map()
    for (const { r, id } of all) {
      if (r.b.t === 'genesis') continue
      if (st.genesisVersion >= 5 && r.b.v < 5) { st.rejected++; continue }
      if (blockedByRevocation(st, r, id)) { st.rejected++; continue }
      const ok = apply(st, r, id)
      if (ok) {
        // Track valid non-owner causal revocations/prunes (e.g. by an admin or inviter)
        if (r.b.by !== st.owner && r.b.v >= 5 && r.b.p && r.b.p.length) {
          if (r.b.t === 'rights' && r.b.invite === false) pushMap(foundRev, r.b.target, id)
          if (r.b.t === 'rights' && r.b.invite === true) pushMap(foundGrant, r.b.target, id)
          if (r.b.t === 'prune') {
            const pr = st.prunes.get(id)
            if (pr) for (const x of pr.removed) pushMap(foundPrune, x, id)
          }
        }
        if (r.b.t === 'report') {
          // the log names the reporter and the target only to devices that can read the report
          const rep = st.reports.get(id)
          st.log.push({ id, t: 'report', by: rep.by, ts: r.b.ts, target: rep.target })
        } else st.log.push({ id, t: r.b.t, by: r.b.by, ts: r.b.ts, target: r.b.target || null, inv: r.b.inv || null, grp: r.b.grp ?? null, report: r.b.report || null, rec: r.b })
      } else st.rejected++
    }
    return { foundRev, foundGrant, foundPrune }
  }

  const { foundRev, foundGrant, foundPrune } = runPass(null, null, null)
  if (foundRev.size || foundPrune.size) {
    // Re-evaluate once with validated non-owner causal revocations/prunes active from the start
    st.nodes.clear(); st.notes.clear(); st.prunes.clear(); st.reports.clear()
    st.ledger = []; st.policy = { ...DEFAULT_POLICY }; st.rules = { ...DEFAULT_RULES }
    st.log = []; st.rejected = 0
    addNode(st, st.owner, null, g.r.b.ts, 'owner', g.r.b.nick || '', 'genesis')
    st.log.push({ id: g.id, t: 'genesis', by: st.owner, ts: g.r.b.ts })
    runPass(foundRev, foundGrant, foundPrune)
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
    spamPenalty: null, // the inviter who lost points because this member was removed for spam: { ipk, d }
    points: POINTS.start,
    invitesMade: 0, // invite records this member created (used, unused or cancelled)
    extraInvites: 0 // invites the owner (or an admin, when allowed) gave on top of the quota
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

// automatic limits: pure functions of the trust points, so every device agrees.
// The owner and admins are scored too, but the limits don't apply to them.
export function autoRevoked (st, ipk) {
  const n = st.nodes.get(ipk)
  if (!n || isStaff(st, ipk) || n.overrides.has('invite')) return false
  return n.points < st.rules.noInvites
}

// Nobody is removed automatically any more (that was 0.4.0's "five spammers"
// rule); a member under the flag line is shown to the owner and admins instead.
export function autoRemoved () {
  return false
}

export function flagged (st, ipk) {
  const n = st.nodes.get(ipk)
  if (!n || isStaff(st, ipk) || st.banned?.has(ipk)) return false
  return n.points < st.rules.flag
}

// A report stakes points, so a member who can't cover the stake can't report.
export function reportBlocked (st, ipk) {
  const n = st.nodes.get(ipk)
  if (!n || isStaff(st, ipk) || n.overrides.has('report')) return false
  return n.points < Math.max(st.rules.minReport, st.rules.stake)
}

export function isBannedIn (st, ipk) {
  const n = st.nodes.get(ipk)
  if (!n || ipk === st.owner) return false
  return n.banned.size > 0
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

// How many invites this member may create in all: the room's quota (or their own) plus
// whatever the owner gave them. Only invites they created count: not their invitees' invites.
export function inviteQuota (st, ipk) {
  if (isStaff(st, ipk)) return Infinity
  const n = st.nodes.get(ipk)
  const q = n && n.rights && n.rights.quota != null ? n.rights.quota : st.policy.quota
  return q === 0 ? Infinity : q + (n ? n.extraInvites : 0)
}

// Who may give more invites to `target` or reset theirs: the owner, and admins only when
// the owner turned that on. Nobody for the owner, and an admin never for themselves.
export function mayGrantInvites (st, by, target) {
  if (!isActive(st, by) || !isActive(st, target) || target === st.owner || target === by) return false
  if (by === st.owner) return true
  return isAdmin(st, by) && st.rules.adminInvites === 1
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

// ------------------------------------------------------------ trust points
function pts (st, ipk, d, why, ts, ref = null) {
  const n = st.nodes.get(ipk)
  // the owner is never scored: no change from any source (stake, appeal, overturned, spammers invited ...)
  if (!n || !d || ipk === st.owner) return
  n.points += d
  st.ledger.push({ ipk, d, why, ts, ref })
}

export function pointsOf (st, ipk) {
  const n = st.nodes.get(ipk)
  return n ? n.points : 0
}

// what the next appeal of this report costs: the first costs `appeal`, each one `appealStep` more
export function appealCost (st, rep) {
  return st.rules.appeal + st.rules.appealStep * rep.appeals
}

const voteWeight = (st, ipk) => Math.max(0, Math.min(POINTS.voteWeightMax, pointsOf(st, ipk) / 100))

// reports this member filed that are still waiting (open, or dismissed but still appealable)
function waitingReports (st, ipk) {
  let c = 0
  for (const r of st.reports.values()) if (!r.legacy && r.by === ipk && !r.final && r.status !== 'confirmed') c++
  return c
}

function applyReport (st, r, id) {
  const b = r.b
  if (b.vl.some((l) => l.length > st.rules.voters)) return false // more voters than this room allows
  if (!canReport(st, b.by) || waitingReports(st, b.by) >= st.rules.openReports) return false
  const inner = openReport(st.reader, st.room, r, id)
  st.reports.set(id, {
    id, v: b.v, legacy: false, by: b.by, ts: b.ts, n: b.n, sl: b.sl || [], jl: b.jl, vl: b.vl,
    L: b.jl.length, // the level of the owner and admins
    lvl: 0, // where the report is now
    status: 'open', // open | confirmed | dismissed
    final: false, // decided by the owner or an admin
    finalBy: null,
    stakes: st.rules.stake, // what the reporter has staked so far (report + appeals)
    appeals: 0,
    paid: 0, // v4 reports: stakes + bonus paid together
    refunded: 0, // v5 reports: stakes refunded on lower-level or staff confirm
    bonusPaid: 0, // v5 reports: bonus paid only on staff confirm
    dismissers: [], // judges who said "not spam" on the way
    confirmers: [], // judges who said "spam"
    votes: new Map(), // voter -> weight, at the current level
    steps: [], // { t: 'verdict'|'appeal'|'skip', by, v, l, ts }
    // only on devices that can read it:
    target: inner ? inner.target : null,
    uid: inner ? inner.uid : '',
    text: inner ? inner.text : '',
    reason: inner ? inner.reason : '',
    mine: inner ? inner.mine : null,
    readable: !!inner
  })
  pts(st, b.by, -st.rules.stake, 'stake', b.ts, id)
  return true
}

// May `by` give this verdict now? `l` and `salt` are what the verdict record carries.
export function mayRule (st, by, rep, l, salt) {
  if (!rep || rep.legacy || !isActive(st, by) || by === rep.by) return false
  if (isStaff(st, by)) {
    if (l !== rep.L) return false
    // On v5 the owner can ALWAYS rule (even if the reporter omitted them from `sl` / boxes).
    // Admins still require their `sl` hash so a reported admin cannot rule on a report about themselves.
    if ((rep.v === 4 || by !== st.owner) && !rep.sl.includes(hashOf(D_JUDGE, rep.n, by, salt))) return false
    // a decision by the owner is final; the owner can overturn an admin's decision
    if (rep.final) return by === st.owner && rep.finalBy !== st.owner
    return true
  }
  return !rep.final && rep.status === 'open' && l === rep.lvl && l < rep.L && rep.jl[l] === hashOf(D_JUDGE, rep.n, by, salt)
}

export function mayVote (st, by, rep, l, salt) {
  if (!rep || rep.legacy || rep.final || rep.status === 'confirmed' || !isActive(st, by) || by === rep.by) return false
  if (l !== rep.lvl || l >= rep.L || rep.votes.has(by)) return false
  return (rep.vl[l] || []).includes(hashOf(D_VOTER, rep.n, by, salt))
}

export function mayAppeal (st, by, rep) {
  if (!rep || rep.legacy || rep.final || rep.status !== 'dismissed' || by !== rep.by || rep.lvl >= rep.L || !isActive(st, by)) return false
  return isStaff(st, by) || pointsOf(st, by) >= appealCost(st, rep)
}

function applyVerdict (st, b, id) {
  const rep = st.reports.get(b.report)
  if (!mayRule(st, b.by, rep, b.l, b.s)) return false
  const staff = isStaff(st, b.by)
  rep.steps.push({ t: 'verdict', by: b.by, v: b.vd, l: rep.lvl, ts: b.ts })
  if (rep.v === 4) {
    // Old v4 reports keep their original scoring so existing logs never change points.
    if (b.vd === 'confirm') {
      if (rep.status !== 'confirmed') {
        rep.paid = rep.stakes + st.rules.bonus
        pts(st, rep.by, rep.paid, 'confirmed', b.ts, rep.id)
        for (const j of rep.dismissers) pts(st, j, -st.rules.overturned, 'overturned', b.ts, rep.id)
        rep.dismissers = []
        rep.status = 'confirmed'
      }
      rep.confirmers.push(b.by)
    } else {
      if (rep.status === 'confirmed') {
        if (rep.paid) pts(st, rep.by, -rep.paid, 'overturned-report', b.ts, rep.id)
        rep.paid = 0
        for (const j of rep.confirmers) pts(st, j, -st.rules.overturned, 'overturned', b.ts, rep.id)
        rep.confirmers = []
      }
      rep.status = 'dismissed'
      rep.dismissers.push(b.by)
    }
  } else if (b.vd === 'confirm') {
    if (staff) {
      // Staff confirmation pays any unrefunded stakes plus the bonus, and overturns
      // earlier "not spam" judges (staff can see target and verify the panel).
      const stakeDue = rep.stakes - rep.refunded
      const bonusDue = rep.bonusPaid ? 0 : st.rules.bonus
      const payout = stakeDue + bonusDue
      if (payout) pts(st, rep.by, payout, 'confirmed', b.ts, rep.id)
      rep.refunded = rep.stakes
      if (bonusDue) rep.bonusPaid = bonusDue
      for (const j of rep.dismissers) pts(st, j, -st.rules.overturned, 'overturned', b.ts, rep.id)
      rep.dismissers = []
      rep.status = 'confirmed'
    } else if (rep.status !== 'confirmed') {
      // Lower-level confirmation refunds the reporter's stakes only (net 0): no
      // bonus and no overturned-judge penalties without staff verification.
      const stakeDue = rep.stakes - rep.refunded
      if (stakeDue) pts(st, rep.by, stakeDue, 'confirmed', b.ts, rep.id)
      rep.refunded = rep.stakes
      rep.status = 'confirmed'
    }
    rep.confirmers.push(b.by)
  } else {
    if (staff && rep.status === 'confirmed') {
      // Staff overturns a confirmed report: claw back whatever was paid and
      // penalize the judges who confirmed it.
      const clawback = rep.refunded + rep.bonusPaid
      if (clawback) pts(st, rep.by, -clawback, 'overturned-report', b.ts, rep.id)
      rep.refunded = 0
      rep.bonusPaid = 0
      for (const j of rep.confirmers) pts(st, j, -st.rules.overturned, 'overturned', b.ts, rep.id)
      rep.confirmers = []
    }
    rep.status = 'dismissed'
    rep.dismissers.push(b.by)
  }
  rep.votes = new Map()
  if (staff) { rep.final = true; rep.finalBy = b.by; rep.lvl = rep.L }
  return true
}

function applyAppeal (st, b) {
  const rep = st.reports.get(b.report)
  if (!mayAppeal(st, b.by, rep)) return false
  const cost = appealCost(st, rep)
  pts(st, b.by, -cost, 'appeal', b.ts, rep.id)
  rep.stakes += cost
  rep.appeals++
  rep.steps.push({ t: 'appeal', by: b.by, l: rep.lvl + 1, ts: b.ts, cost })
  rep.lvl++
  rep.status = 'open'
  rep.votes = new Map()
  return true
}

function applyVote (st, b) {
  const rep = st.reports.get(b.report)
  if (!mayVote(st, b.by, rep, b.l, b.s)) return false
  rep.votes.set(b.by, voteWeight(st, b.by))
  const total = [...rep.votes.values()].reduce((a, x) => a + x, 0)
  if (total >= st.rules.votesToSkip - 1e-9) {
    // enough weight from outside the branch: the report moves up a level for free
    rep.steps.push({ t: 'skip', l: rep.lvl + 1, ts: b.ts, voters: [...rep.votes.keys()] })
    rep.lvl++
    rep.status = 'open'
    rep.votes = new Map()
  }
  return true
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
    case 'invgive': {
      if (!mayGrantInvites(st, by, b.target)) return false
      const n = st.nodes.get(b.target)
      if (n.extraInvites >= EXTRA_INVITES_MAX) return false
      n.extraInvites = Math.min(EXTRA_INVITES_MAX, n.extraInvites + b.n)
      return true
    }
    case 'invreset': {
      // a fresh start: the count of invites made goes back to 0 and any extra invites are dropped
      if (!mayGrantInvites(st, by, b.target)) return false
      const n = st.nodes.get(b.target)
      n.invitesMade = 0
      n.extraInvites = 0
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
      for (const x of confirmed) {
        const n = st.nodes.get(x)
        n.confirmed.add(id)
        // whoever invited a confirmed spammer loses points (once per spammer)
        if (!n.spamPenalty && n.parent && st.nodes.has(n.parent)) {
          n.spamPenalty = { ipk: n.parent, d: st.rules.spammerInvited } // what was taken, so an undo gives back the same
          pts(st, n.parent, -st.rules.spammerInvited, 'spammer-invited', b.ts, x)
        }
      }
      st.prunes.set(id, { id, by, ts: b.ts, target: b.target, branch: b.branch, keep: b.keep, spam: b.spam, note: b.note || '', removed, confirmed, undone: null })
      return true
    }
    case 'unprune': {
      const p = st.prunes.get(b.prune)
      if (by !== st.owner || !p || p.undone) return false
      p.undone = { by, ts: b.ts }
      for (const x of p.removed) st.nodes.get(x).banned.delete(p.id)
      for (const x of p.confirmed) {
        const n = st.nodes.get(x)
        n.confirmed.delete(p.id)
        if (!n.confirmed.size && n.spamPenalty) {
          pts(st, n.spamPenalty.ipk, n.spamPenalty.d, 'spammer-undone', b.ts, x)
          n.spamPenalty = null
        }
      }
      return true
    }
    case 'report': {
      if (b.n) return applyReport(st, r, id)
      const inner = openLegacyReport(st.reader, st.room, r, id)
      if (!inner) return false // sealed for other people
      const { by: rb, target } = inner
      if (!canReport(st, rb) || rb === target || !st.nodes.has(target)) return false
      for (const x of st.reports.values()) {
        if (x.by === rb && x.target === target && (x.uid || '') === inner.uid && !x.dismissed) return false // duplicate
      }
      st.reports.set(id, { id, legacy: true, by: rb, target, ts: b.ts, uid: inner.uid, text: inner.text, reason: inner.reason, dismissed: null, locked: false, overruled: null })
      return true
    }
    case 'dismiss': {
      const rep = st.reports.get(b.report)
      if (!rep || !rep.legacy || !mayDismiss(st, by, rep)) return false
      const staff = isStaff(st, by)
      // staff agreeing with an inviter's decision keeps the inviter's name on it
      rep.dismissed = { by, ts: b.ts, staff, ...(rep.dismissed ? { first: rep.dismissed.by } : {}) }
      return true
    }
    case 'reopen': {
      const rep = st.reports.get(b.report)
      if (!rep || !rep.legacy || !mayReopen(st, by, rep)) return false
      if (!rep.dismissed.staff) rep.overruled = { inviter: rep.dismissed.by, by, ts: b.ts }
      rep.dismissed = null
      rep.locked = true // from now on only the owner or an admin can dismiss it
      return true
    }
    case 'verdict': return applyVerdict(st, b, id)
    case 'appeal': return applyAppeal(st, b)
    case 'vote': return applyVote(st, b)
    case 'override': {
      if (by !== st.owner || !st.nodes.has(b.target)) return false
      st.nodes.get(b.target).overrides.add(b.what)
      return true
    }
    case 'rules': {
      if (by !== st.owner) return false
      st.rules = Object.fromEntries(RULE_KEYS.map((k) => [k, b[k]]))
      st.policy = { ...st.policy, quota: b.quota }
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
  for (const r of st.reports.values()) if (r.target === ipk && (r.legacy ? !r.dismissed : r.status === 'open')) c++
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
      groupJoins: 0, // people who joined through this member's group links
      points: n.ipk === st.owner ? null : n.points,
      overturned: st.ledger.filter((e) => e.ipk === n.ipk && e.why === 'overturned').length
    })
  }
  for (const n of st.nodes.values()) {
    const note = n.inv && st.notes.get(n.inv)
    const c = note && note.group ? per.get(n.parent) : null
    if (c) c.groupJoins++
  }
  for (const r of st.reports.values()) {
    if (!r.legacy) {
      const t = r.target && per.get(r.target)
      if (t) { t.reports++; if (r.status === 'dismissed') t.reportsDismissed++; else if (r.status === 'open') t.reportsOpen++ }
      const by = per.get(r.by)
      if (by) { by.reportsMade++; if (r.final && r.status === 'dismissed') by.falseReports++ }
      for (const s of r.steps) {
        if (s.t !== 'verdict' || s.v !== 'dismiss' || isStaff(st, s.by)) continue
        const x = per.get(s.by)
        if (x) x.dismissals++
      }
      continue
    }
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

// What `me` can do about a report right now (reports with points only).
const STAFF_SALT = '0'.repeat(32)
export function reportActions (st, me, r) {
  const out = { rule: false, vote: false, appeal: false, l: null, s: null }
  if (!r || r.legacy) return out
  if (r.v >= 5 && me === st.owner) {
    const s = (r.mine && r.mine.s) || STAFF_SALT
    if (mayRule(st, me, r, r.L, s)) Object.assign(out, { rule: true, l: r.L, s })
    if (r.mine && r.mine.role === 'r') out.appeal = mayAppeal(st, me, r)
    return out
  }
  if (!r.mine) return out
  const { role, l, s } = r.mine
  if (role === 's' || role === 'j') {
    const lv = role === 's' ? r.L : l
    if (mayRule(st, me, r, lv, s)) Object.assign(out, { rule: true, l: lv, s })
  }
  if (role === 'v' && mayVote(st, me, r, l, s)) Object.assign(out, { vote: true, l, s })
  if (role === 'r') out.appeal = mayAppeal(st, me, r)
  return out
}

// Open reports this device should be alerted about.
export function alertsFor (st, me) {
  const out = []
  for (const r of st.reports.values()) {
    if (!r.legacy) {
      const a = reportActions(st, me, r)
      // a judge or voter: something to decide; the reporter: a "not spam" they can appeal
      if ((a.rule && r.status === 'open') || a.vote || a.appeal) out.push(r)
      continue
    }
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
    if (st.banned.has(n.ipk)) continue
    if (flagged(st, n.ipk)) out.push({ kind: 'flag', target: n.ipk, points: n.points })
    if (autoRevoked(st, n.ipk)) out.push({ kind: 'invite', target: n.ipk, points: n.points })
    if (reportBlocked(st, n.ipk)) out.push({ kind: 'report', target: n.ipk, points: n.points })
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
    autoRemoved: false,
    autoRevoked: autoRevoked(st, n.ipk),
    flagged: flagged(st, n.ipk),
    // trust points: for the member themselves and for the owner and admins
    points: n.ipk !== st.owner && (staff || n.ipk === me) ? n.points : null,
    byOwner: n.parent === st.owner && n.via !== 'legacy', // invited directly by the owner
    reportBlocked: reportBlocked(st, n.ipk),
    canInvite: canInvite(st, n.ipk),
    quota: inviteQuota(st, n.ipk) === Infinity ? 0 : inviteQuota(st, n.ipk),
    invitesMade: n.invitesMade,
    extraInvites: n.extraInvites,
    canGrantInvites: mayGrantInvites(st, me, n.ipk),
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
  const reports = [...st.reports.values()].filter((r) => r.legacy ? (staff || r.by === me || alertRecipients(st, r.target).has(me)) : (r.readable || (me === st.owner && r.v >= 5)))
    .map((r) => {
      if (r.legacy) {
        return {
          ...r,
          canDismiss: mayDismiss(st, me, r),
          canReopen: mayReopen(st, me, r),
          review: !!(r.dismissed && !r.dismissed.staff) // an inviter's decision nobody senior has confirmed yet
        }
      }
      const a = reportActions(st, me, r)
      const total = [...r.votes.values()].reduce((x, y) => x + y, 0)
      // For staff on a readable report, flag any non-staff judge who wasn't actually
      // in the target's inviter chain (protects against framing via forged jl).
      let bogusJudges = []
      if (staff && r.readable && r.target && st.nodes.has(r.target)) {
        const chain = new Set()
        for (let cur = st.nodes.get(r.target)?.parent; cur && !chain.has(cur); cur = st.nodes.get(cur)?.parent) chain.add(cur)
        const judges = [...new Set([...r.dismissers, ...r.confirmers])].filter((j) => !isStaff(st, j))
        bogusJudges = judges.filter((j) => !chain.has(j))
      }
      return {
        id: r.id, v: r.v, legacy: false, by: r.by, ts: r.ts, target: r.target, uid: r.uid, text: r.text, reason: r.reason,
        unreadable: !r.readable,
        bogusJudges,
        status: r.status, lvl: r.lvl, L: r.L, final: r.final, finalBy: r.finalBy, stakes: r.stakes, appeals: r.appeals,
        paidOut: r.v === 4 ? (r.paid || 0) : (r.refunded + r.bonusPaid),
        steps: r.steps.map((x) => ({ ...x })),
        role: r.mine ? r.mine.role : (me === st.owner && r.v >= 5 ? 's' : null),
        votes: r.votes.size,
        voteWeight: Math.round(total * 100) / 100,
        canRule: a.rule, canVote: a.vote, canAppeal: a.appeal, ruleLevel: a.l,
        appealCost: appealCost(st, r),
        canDismiss: false, canReopen: false, dismissed: r.status === 'dismissed' ? { by: r.dismissers[r.dismissers.length - 1] || r.finalBy, staff: r.final } : null
      }
    })
  // names for people mentioned in the reports this device can read, who may not
  // be in the tree it is allowed to show (a judge sees the reporter's name)
  const names = {}
  for (const r of reports) {
    for (const k of [r.by, r.target, r.dismissed && r.dismissed.by, r.dismissed && r.dismissed.first, r.overruled && r.overruled.by, r.overruled && r.overruled.inviter, ...(r.steps || []).map((x) => x.by)]) {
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
    // the owner is never scored, so there is no number to show
    points: st.nodes.has(me) && me !== st.owner ? st.nodes.get(me).points : null,
    flagged: flagged(st, me),
    rules: { ...st.rules, quota: st.policy.quota, start: POINTS.start, voteWeightMax: POINTS.voteWeightMax },
    defaultRules: { ...DEFAULT_RULES, quota: DEFAULT_POLICY.quota },
    ruleBounds: { ...RULE_BOUNDS, quota: [0, QUOTA_MAX] },
    ownerExempt: me === st.owner,
    // my own points history (nobody else's)
    ledger: st.ledger.filter((e) => e.ipk === me).slice(-50).map((e) => ({ d: e.d, why: e.why, ts: e.ts })),
    // -1 = no limit (the view crosses JSON, which has no Infinity)
    invitesLeft: inviteQuota(st, me) === Infinity ? -1 : Math.max(0, inviteQuota(st, me) - (st.nodes.get(me)?.invitesMade || 0)),
    policy: { ...st.policy },
    // who the owner invited directly: every member can see this, whatever part of the tree they see
    ownerInvited: [...st.nodes.values()].filter((n) => n.parent === st.owner && n.via !== 'legacy' && !st.banned.has(n.ipk)).sort((a, b) => a.ts - b.ts).map((n) => ({ ipk: n.ipk, nick: n.nick })),
    nodes,
    prunes,
    invites,
    reports,
    names,
    alerts: alertsFor(st, me).map((r) => r.id),
    auto: autoActions(st).filter((a) => staff || visible.has(a.target)),
    // anything about a report shows only on devices that can read the report
    log: st.log.filter((e) => {
      if (e.t === 'report' || e.t === 'verdict' || e.t === 'appeal' || e.t === 'vote') {
        const r = st.reports.get(e.t === 'report' ? e.id : e.report)
        return !!r && (r.legacy ? (staff || visible.has(e.by) || (e.target && visible.has(e.target))) : (r.readable || (me === st.owner && r.v >= 5)))
      }
      return staff || visible.has(e.by) || (e.target && visible.has(e.target))
    })
      .slice(-300).map((e) => {
        const out = { id: e.id, t: e.t, by: e.by, ts: e.ts, target: e.target }
        if (e.t === 'invgive') out.n = e.rec.n
        if (e.t === 'verdict' || e.t === 'appeal' || e.t === 'vote') {
          const r = st.reports.get(e.report)
          out.report = e.report
          out.target = r ? r.target : null
          if (e.t === 'verdict') out.v = e.rec.vd
        }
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
