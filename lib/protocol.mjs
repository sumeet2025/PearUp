// Wire-protocol schema validation.
//
// Every message from a peer passes through `validateEnvelope` before anything
// else looks at it. It returns a freshly built, whitelisted copy (unknown
// fields are dropped, strings are length-capped, numbers must be finite) or
// null when the message is malformed. Relays forward the clean copy only.

import { cleanRecord } from './tree.mjs'

export const MAX_LINE_BYTES = 64 * 1024 // one wire message (JSON line)
export const MAX_CHAT = 2000
export const MAX_NICK = 32
export const MAX_ROOM_NAME = 48
export const MIN_MEMBERS = 2
export const MAX_MEMBERS = 64
export const DEFAULT_MAX_MEMBERS = 8

const ID_RE = /^[0-9a-f]{16}$/
const IDENT_RE = /^[0-9a-f]{64}$/ // device identity (Ed25519 public key)
const SIG_RE = /^[0-9a-f]{128}$/
const ROOM_ID_RE = /^[0-9a-f]{8}$/
export const MAX_BANS = 256
const UID_RE = /^[0-9a-zA-Z_-]{1,40}$/
const GAME_ID_RE = /^[0-9a-zA-Z_-]{1,40}$/

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isStr = (v, max, min = 0) => typeof v === 'string' && v.length >= min && v.length <= max
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max
const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
const id = (v) => (typeof v === 'string' && ID_RE.test(v) ? v : null)

function cleanText (v, max) {
  // strip control chars except newline/tab, then cap
  return String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max)
}

export function cleanNick (v) {
  const n = cleanText(typeof v === 'string' ? v : 'peer', MAX_NICK).trim()
  return n || 'peer'
}

export function cleanRoomName (v) {
  if (typeof v !== 'string') return ''
  return cleanText(v, MAX_ROOM_NAME).replace(/[\n\t]/g, ' ').trim()
}

// The member limits offered when creating a room, same choices as group links.
// 0 = "No limit": stored as MAX_MEMBERS (64), the most a room can hold, since
// every device checks the limit with a plain number.
export const ROOM_MAX_CHOICES = [5, 10, 25, 50, 0]

// The room's member limit. 0 (No limit) becomes MAX_MEMBERS; anything that
// isn't a whole number from MIN_MEMBERS to MAX_MEMBERS becomes the default.
// Older rooms with other limits (2, 4, 8, 16, 32) keep them.
export function cleanMax (v) {
  if (v === 0) return MAX_MEMBERS
  return isInt(v, MIN_MEMBERS, MAX_MEMBERS) ? v : DEFAULT_MAX_MEMBERS
}

function member (m) {
  if (!isObj(m)) return null
  const mid = id(m.id)
  if (!mid) return null
  const out = {
    id: mid,
    nick: cleanNick(m.nick),
    inCall: m.inCall === true,
    kind: m.kind === 'audio' || m.kind === 'video' ? m.kind : null
  }
  // self-signed device identity of the member (only trusted on its own report,
  // and only after the signature over room + member id checks out)
  if (typeof m.ipk === 'string' && IDENT_RE.test(m.ipk) && typeof m.isig === 'string' && SIG_RE.test(m.isig)) {
    out.ipk = m.ipk
    out.isig = m.isig
  }
  return out
}

// Owner-signed ban list. Rebuilt field by field; the signature is checked later
// against exactly these fields.
export function cleanBanList (l) {
  if (!isObj(l) || l.v !== 1) return null
  if (!ROOM_ID_RE.test(l.room) || !IDENT_RE.test(l.owner)) return null
  if (!isInt(l.seq, 0, 1e9) || !isNum(l.ts) || !Array.isArray(l.bans) || l.bans.length > MAX_BANS) return null
  const bans = []
  for (const b of l.bans) {
    if (!isObj(b) || !IDENT_RE.test(b.ipk) || !isNum(b.ts)) return null
    bans.push({ ipk: b.ipk, nick: cleanNick(b.nick), ts: b.ts })
  }
  return { v: 1, room: l.room, owner: l.owner, seq: l.seq, ts: l.ts, bans }
}

export const MAX_RECS_PER_MSG = 40

export function cleanRekey (n) {
  if (!isObj(n) || n.v !== 4 || !ROOM_ID_RE.test(n.room) || !isInt(n.epoch, 1, 1e9) || !IDENT_RE.test(n.key)) return null
  if (!IDENT_RE.test(n.by) || !isNum(n.ts)) return null
  if (n.why !== '' && !/^[0-9a-f]{32}$/.test(n.why)) return null
  return { v: 4, room: n.room, epoch: n.epoch, key: n.key, by: n.by, ts: n.ts, why: n.why }
}

function player (p) {
  if (!isObj(p) || !id(p.id)) return null
  return { id: p.id, nick: cleanNick(p.nick) }
}

function idMap (o, valueOk) {
  const out = {}
  if (!isObj(o)) return out
  let n = 0
  for (const [k, v] of Object.entries(o)) {
    if (++n > 16) break
    if (ID_RE.test(k) && valueOk(v)) out[k] = v
  }
  return out
}

function gameState (s) {
  if (!isObj(s)) return null
  const out = {}
  if (s.id != null) { if (!isStr(s.id, 40)) return null; out.id = s.id }
  if (s.host != null) { if (!id(s.host)) return null; out.host = s.host }
  if (!isStr(s.phase, 16, 1)) return null
  out.phase = s.phase
  if (Array.isArray(s.players)) out.players = s.players.slice(0, 8).map(player).filter(Boolean)
  if (isInt(s.qIndex, 0, 100)) out.qIndex = s.qIndex
  if (isInt(s.qTotal, 0, 100)) out.qTotal = s.qTotal
  out.scores = idMap(s.scores, (v) => isInt(v, -1e6, 1e6))
  if (isStr(s.question, 400)) out.question = s.question
  if (Array.isArray(s.options)) out.options = s.options.slice(0, 6).filter((o) => isStr(o, 200)).map(String)
  if (Array.isArray(s.answered)) out.answered = s.answered.slice(0, 16).filter((x) => ID_RE.test(x))
  if (isNum(s.endsAt)) out.endsAt = s.endsAt
  if (isInt(s.correct, 0, 5)) out.correct = s.correct
  if (isObj(s.results)) {
    out.results = idMap(s.results, (v) => isObj(v) && isInt(v.index, -1, 5) && typeof v.correct === 'boolean' && isInt(v.points, 0, 1000))
    for (const k of Object.keys(out.results)) {
      const r = out.results[k]
      out.results[k] = { index: r.index, correct: r.correct, points: r.points }
    }
  }
  if (Array.isArray(s.winners)) out.winners = s.winners.slice(0, 16).filter((x) => ID_RE.test(x))
  if (isStr(s.reason, 120)) out.reason = s.reason
  return out
}

function signalData (d) {
  if (!isObj(d)) return null
  if (d.kind === 'offer' || d.kind === 'answer') {
    if (!isStr(d.sdp, 30000, 1)) return null
    return { kind: d.kind, sdp: d.sdp }
  }
  if (d.kind === 'ice') {
    const c = d.candidate
    if (c === null) return { kind: 'ice', candidate: null }
    if (!isObj(c) || !isStr(c.candidate, 1000)) return null
    return {
      kind: 'ice',
      candidate: {
        candidate: c.candidate,
        sdpMid: isStr(c.sdpMid, 64) ? c.sdpMid : null,
        sdpMLineIndex: isInt(c.sdpMLineIndex, 0, 64) ? c.sdpMLineIndex : null,
        usernameFragment: isStr(c.usernameFragment, 64) ? c.usernameFragment : null
      }
    }
  }
  return null
}

// Returns a clean envelope or null.
export function validateEnvelope (msg) {
  if (!isObj(msg)) return null
  const { ch, t } = msg
  if (!isStr(ch, 8, 1) || !isStr(t, 16, 1)) return null

  const out = { ch, t }
  if (msg.uid != null) {
    if (typeof msg.uid !== 'string' || !UID_RE.test(msg.uid)) return null
    out.uid = msg.uid
  }
  if (msg.to != null) {
    if (!id(msg.to)) return null
    out.to = msg.to
  }
  if (msg.from != null) {
    if (!id(msg.from)) return null
    out.from = msg.from
  }

  const needFrom = () => out.from != null

  switch (ch) {
    case 'sys':
      switch (t) {
        case 'hello': {
          // connection-scoped; identifies the peer and carries room meta
          const hid = id(msg.id)
          if (!hid) return null
          out.id = hid
          // the device identity and its signature over this very connection
          if (typeof msg.ipk !== 'string' || !IDENT_RE.test(msg.ipk)) return null
          if (typeof msg.isig !== 'string' || !SIG_RE.test(msg.isig)) return null
          out.ipk = msg.ipk
          out.isig = msg.isig
          if (typeof msg.own === 'string' && IDENT_RE.test(msg.own)) out.own = msg.own // who this peer believes owns the room
          out.nick = cleanNick(msg.nick)
          const name = cleanRoomName(msg.name)
          if (name) out.name = name
          if (msg.max != null) out.max = cleanMax(msg.max)
          // still looking for the room behind these words (not a member of it yet)
          if (msg.lb === true) out.lb = true
          return out
        }
        case 'full':
          out.max = cleanMax(msg.max)
          out.name = cleanRoomName(msg.name)
          return out
        case 'roster': {
          if (!needFrom() || !Array.isArray(msg.members) || msg.members.length > MAX_MEMBERS) return null
          out.members = msg.members.map(member).filter(Boolean)
          out.ts = isNum(msg.ts) ? msg.ts : Date.now()
          return out
        }
        case 'bans':
        case 'removed': {
          const list = cleanBanList(msg.list)
          if (!list || typeof msg.sig !== 'string' || !SIG_RE.test(msg.sig)) return null
          out.list = list
          out.sig = msg.sig
          return out
        }
        case 'rotate': {
          if (!isStr(msg.invite, 300, 3) || !ROOM_ID_RE.test(msg.newId) || !ROOM_ID_RE.test(msg.oldId)) return null
          if (!IDENT_RE.test(msg.owner) || !isNum(msg.ts) || typeof msg.rsig !== 'string' || !SIG_RE.test(msg.rsig)) return null
          const list = msg.list == null ? null : cleanBanList(msg.list)
          if (msg.list != null && (!list || typeof msg.sig !== 'string' || !SIG_RE.test(msg.sig))) return null
          out.invite = msg.invite
          out.newId = msg.newId
          out.oldId = msg.oldId
          out.owner = msg.owner
          out.ts = msg.ts
          out.rsig = msg.rsig
          const name = cleanRoomName(msg.name)
          if (name) out.name = name
          if (msg.max != null) out.max = cleanMax(msg.max)
          if (list) { out.list = list; out.sig = msg.sig }
          return out
        }
        case 'leaving':
          if (!needFrom()) return null
          out.ts = isNum(msg.ts) ? msg.ts : Date.now()
          return out
        case 'rekey': {
          // invite-tree room: new hidden room key, signed by the owner, an admin or a pruner
          const n = cleanRekey(msg.n)
          if (!n || typeof msg.s !== 'string' || !SIG_RE.test(msg.s)) return null
          out.n = n
          out.s = msg.s
          if (msg.pr != null) { const pr = cleanRecord(msg.pr); if (!pr) return null; out.pr = pr }
          return out
        }
        case 'upgrade': {
          // legacy words room -> invite-tree room, signed by the owner
          const n = msg.n
          if (!isObj(n) || !ROOM_ID_RE.test(n.oldId) || !ROOM_ID_RE.test(n.room) || !IDENT_RE.test(n.key) || !IDENT_RE.test(n.owner)) return null
          if (!isNum(n.ts) || !/^[0-9a-f]{32}$/.test(n.gid) || typeof msg.s !== 'string' || !SIG_RE.test(msg.s)) return null
          if (!Array.isArray(msg.recs) || msg.recs.length > MAX_MEMBERS + 1) return null
          out.n = { oldId: n.oldId, room: n.room, key: n.key, owner: n.owner, ts: n.ts, gid: n.gid }
          out.s = msg.s
          out.recs = msg.recs.map(cleanRecord).filter(Boolean)
          const list = msg.list == null ? null : cleanBanList(msg.list)
          if (msg.list != null && (!list || typeof msg.sig !== 'string' || !SIG_RE.test(msg.sig))) return null
          if (list) { out.list = list; out.sig = msg.sig }
          const name = cleanRoomName(msg.name)
          if (name) out.name = name
          if (msg.max != null) out.max = cleanMax(msg.max)
          return out
        }
      }
      return null

    case 'tree':
      // the replicated invite-tree log
      switch (t) {
        case 'have':
          if (!isInt(msg.n, 0, 100000) || typeof msg.h !== 'string' || !/^[0-9a-f]{64}$/.test(msg.h)) return null
          out.n = msg.n
          out.h = msg.h
          if (msg.d === 1) out.d = 1
          return out
        case 'ids':
        case 'want':
          if (!Array.isArray(msg.ids) || msg.ids.length > 500) return null
          if (!msg.ids.every((id) => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id))) return null
          out.ids = msg.ids
          return out
        case 'recs':
          if (!Array.isArray(msg.recs) || msg.recs.length > MAX_RECS_PER_MSG) return null
          out.recs = msg.recs.map(cleanRecord).filter(Boolean)
          return out
      }
      return null

    case 'gate':
      // invite redemption on a connection authenticated with invite words only
      switch (t) {
        case 'offer':
          if (!ROOM_ID_RE.test(msg.room) || !/^[0-9a-f]{32}$/.test(msg.inv) || !IDENT_RE.test(msg.owner) || !IDENT_RE.test(msg.inviter)) return null
          out.room = msg.room
          out.inv = msg.inv
          out.owner = msg.owner
          out.inviter = msg.inviter
          out.name = cleanRoomName(msg.name)
          if (msg.max != null) out.max = cleanMax(msg.max)
          return out
        case 'redeem': {
          const rec = cleanRecord(msg.rec)
          if (!rec || rec.b.t !== 'join') return null
          out.rec = rec
          return out
        }
        case 'ticket':
          if (!ROOM_ID_RE.test(msg.room) || !IDENT_RE.test(msg.key) || !isInt(msg.epoch, 0, 1e9) || !IDENT_RE.test(msg.owner)) return null
          out.room = msg.room
          out.key = msg.key
          out.epoch = msg.epoch
          out.owner = msg.owner
          out.name = cleanRoomName(msg.name)
          if (msg.max != null) out.max = cleanMax(msg.max)
          if (msg.again === true) out.again = true
          return out
        case 'refused':
          out.reason = isStr(msg.reason, 160) ? cleanText(msg.reason, 160) : 'refused'
          return out
      }
      return null

    case 'chat':
      if (t !== 'msg' || !needFrom() || !isStr(msg.text, MAX_CHAT, 1)) return null
      out.nick = cleanNick(msg.nick)
      out.text = cleanText(msg.text, MAX_CHAT)
      out.ts = isNum(msg.ts) ? msg.ts : Date.now()
      return out

    case 'call':
      if (t !== 'signal' || !needFrom() || !out.to) return null
      out.data = signalData(msg.data)
      return out.data ? out : null

    case 'game':
      if (!needFrom() && t !== 'start' && t !== 'state') return null
      if (msg.g === 'chess') return chessEnvelope(msg, out)
      if (msg.g != null) return null
      switch (t) {
        case 'start':
          if (!isStr(msg.gameId, 40, 1) || !GAME_ID_RE.test(msg.gameId) || !id(msg.host)) return null
          out.gameId = msg.gameId
          out.host = msg.host
          out.players = Array.isArray(msg.players) ? msg.players.slice(0, 4).map(player).filter(Boolean) : []
          out.ts = isNum(msg.ts) ? msg.ts : Date.now()
          return out
        case 'state': {
          if (!isStr(msg.gameId, 40, 1)) return null
          const st = gameState(msg.state)
          if (!st) return null
          out.gameId = msg.gameId
          out.state = st
          return out
        }
        case 'action': {
          if (!isStr(msg.gameId, 40, 1) || !isObj(msg.action)) return null
          const a = msg.action
          if (a.kind === 'answer') {
            if (!isInt(a.index, 0, 3)) return null
            out.action = { kind: 'answer', index: a.index }
          } else if (a.kind === 'next' || a.kind === 'end') {
            out.action = { kind: a.kind }
          } else return null
          out.gameId = msg.gameId
          return out
        }
        case 'end':
          if (!isStr(msg.gameId, 40, 1)) return null
          out.gameId = msg.gameId
          out.reason = isStr(msg.reason, 120) ? msg.reason : 'ended by host'
          return out
      }
      return null
  }
  return null
}

function chessEnvelope (msg, out) {
  out.g = 'chess'
  if (!out.from || !isStr(msg.gameId, 40, 1) || !GAME_ID_RE.test(msg.gameId)) return null
  out.gameId = msg.gameId
  switch (out.t) {
    case 'invite':
      if (!id(msg.white) || !id(msg.black)) return null
      out.white = msg.white
      out.black = msg.black
      out.nick = cleanNick(msg.nick)
      return out
    case 'accept':
    case 'resign':
      return out
    case 'decline':
      if (msg.reason === 'busy') out.reason = 'busy'
      return out
    case 'move': {
      const m = msg.move
      if (!isObj(m) || !isStr(m.from, 2, 2) || !isStr(m.to, 2, 2)) return null
      if (!isInt(msg.ply, 0, 5000) || !isStr(msg.fen, 100, 1) || !isStr(msg.san, 16, 1)) return null
      out.ply = msg.ply
      out.move = { from: m.from, to: m.to }
      if (m.promotion != null) {
        if (!isStr(m.promotion, 1, 1)) return null
        out.move.promotion = m.promotion
      }
      out.fen = msg.fen
      out.san = msg.san
      return out
    }
    case 'reject':
      out.ply = isInt(msg.ply, 0, 5000) ? msg.ply : 0
      out.reason = isStr(msg.reason, 120) ? msg.reason : 'unknown'
      return out
  }
  return null
}
