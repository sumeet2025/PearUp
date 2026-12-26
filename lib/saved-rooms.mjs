// Saved rooms: the list of rooms this device knows, persisted locally.
//
// Each record keeps the room's name, its invite (the secret that lets you back
// in), when it was last used, and the local block list. The file is written
// with owner-only permissions; the Electron app additionally encrypts it with
// the OS keychain (safeStorage) through the `codec` hook.
import fs from 'node:fs'
import path from 'node:path'
import { cleanRoomName, cleanMax, cleanNick, cleanBanList, cleanRekey, validateEnvelope } from './protocol.mjs'
import { cleanRecord as cleanTreeRecord, MAX_RECORDS } from './tree.mjs'

const ID_RE = /^[0-9a-f]{8}$/
const KEY_RE = /^[0-9a-f]{64}$/
const MAX_ROOMS = 200

const plain = {
  encode: (text) => Buffer.from(text, 'utf8'),
  decode: (buf) => buf.toString('utf8')
}

function cleanBansRecord (b) {
  if (!b || typeof b !== 'object') return null
  const list = cleanBanList(b.list)
  return list && typeof b.sig === 'string' && /^[0-9a-f]{128}$/.test(b.sig) ? { list, sig: b.sig } : null
}

// Invite-tree room: the hidden room key, its epoch, the previous keys (for
// catch-up) and the signed tree records. Rebuilt field by field.
export function cleanTree (t) {
  if (!t || typeof t !== 'object' || !ID_RE.test(t.room) || !KEY_RE.test(t.key)) return null
  const out = {
    room: t.room,
    key: t.key,
    epoch: Number.isInteger(t.epoch) && t.epoch > 0 ? t.epoch : 1,
    owner: KEY_RE.test(t.owner) ? t.owner : '',
    prev: (Array.isArray(t.prev) ? t.prev : []).filter((p) => p && KEY_RE.test(p.topic) && KEY_RE.test(p.secret) && Number.isInteger(p.epoch))
      .slice(0, 3).map((p) => ({ epoch: p.epoch, topic: p.topic, secret: p.secret })),
    records: (Array.isArray(t.records) ? t.records : []).slice(0, MAX_RECORDS).map(cleanTreeRecord).filter(Boolean),
    rekey: null,
    upgrade: null
  }
  if (t.rekey && typeof t.rekey === 'object') {
    const n = cleanRekey(t.rekey.n)
    if (n && typeof t.rekey.s === 'string' && /^[0-9a-f]{128}$/.test(t.rekey.s)) {
      out.rekey = { n, s: t.rekey.s }
      const pr = t.rekey.pr ? cleanTreeRecord(t.rekey.pr) : null
      if (pr) out.rekey.pr = pr
    }
  }
  if (t.upgrade && typeof t.upgrade === 'object') {
    const u = validateEnvelope({ ...t.upgrade, ch: 'sys', t: 'upgrade' })
    if (u) out.upgrade = u
  }
  return out
}

function cleanRecord (r) {
  if (!r || typeof r !== 'object' || !ID_RE.test(r.id)) return null
  const isTree = r.kind === 'tree'
  const tree = isTree ? cleanTree(r.tree) : null
  if (isTree && (!tree || tree.room !== r.id)) return null
  if (!isTree && (typeof r.invite !== 'string' || r.invite.length === 0 || r.invite.length > 300)) return null
  const kind = isTree ? 'tree' : r.kind === 'short' ? 'short' : 'invite'
  const now = Date.now()
  return {
    id: r.id,
    name: cleanRoomName(r.name),
    invite: isTree ? '' : r.invite,
    kind,
    mode: kind === 'tree' ? 'tree' : kind === 'short' ? 'short' : r.mode === 'high' ? 'high' : 'standard',
    ...(tree ? { tree } : {}),
    max: r.max == null ? null : cleanMax(r.max),
    owner: r.owner === true,
    open: r.open === true,
    createdAt: Number.isFinite(r.createdAt) ? r.createdAt : now,
    lastUsed: Number.isFinite(r.lastUsed) ? r.lastUsed : now,
    ownerKey: KEY_RE.test(r.ownerKey) ? r.ownerKey : '',
    bans: cleanBansRecord(r.bans),
    blocked: (Array.isArray(r.blocked) ? r.blocked : [])
      .filter((b) => b && KEY_RE.test(b.key))
      .slice(0, 256)
      .map((b) => ({ key: b.key, nick: cleanNick(b.nick), reason: String(b.reason || 'user').slice(0, 16), ts: Number(b.ts) || now }))
  }
}

export function createSavedRooms ({ file, codec = plain } = {}) {
  let state = { version: 1, nick: '', rooms: [] }

  async function load () {
    try {
      const raw = await codec.decode(fs.readFileSync(file))
      const data = JSON.parse(raw)
      state = {
        version: 1,
        nick: cleanNick(data.nick || '') === 'peer' && !data.nick ? '' : cleanNick(data.nick),
        rooms: (Array.isArray(data.rooms) ? data.rooms : []).map(cleanRecord).filter(Boolean).slice(0, MAX_ROOMS)
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        // unreadable/corrupt: keep a copy, start fresh rather than crash
        try { fs.renameSync(file, file + '.bad') } catch {}
      }
      state = { version: 1, nick: '', rooms: [] }
    }
    return snapshot()
  }

  let saving = null
  let dirty = false
  let saveSeq = 0

  async function writeOnce () {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const encoded = await codec.encode(JSON.stringify(state))
    const tmp = `${file}.${process.pid}.${++saveSeq}.tmp`
    fs.writeFileSync(tmp, encoded, { mode: 0o600 })
    fs.renameSync(tmp, file)
    try { fs.chmodSync(file, 0o600) } catch {}
  }

  function save () {
    dirty = true
    if (saving) return saving
    saving = (async () => {
      try {
        while (dirty) {
          dirty = false
          await writeOnce()
        }
      } finally {
        saving = null
      }
    })()
    return saving
  }

  function snapshot () {
    return {
      nick: state.nick,
      rooms: [...state.rooms].sort((a, b) => b.lastUsed - a.lastUsed).map((r) => ({ ...r, blocked: [...r.blocked] }))
    }
  }

  const find = (id) => state.rooms.find((r) => r.id === id)

  return {
    load,
    list: snapshot,
    async setNick (nick) {
      state.nick = String(nick || '').trim().slice(0, 32)
      await save()
      return snapshot()
    },
    // add or update (keeps createdAt / blocked unless given)
    async upsert (rec) {
      const clean = cleanRecord(rec)
      if (!clean) throw new Error('Invalid room record')
      const cur = find(clean.id)
      if (cur) {
        Object.assign(cur, {
          ...clean,
          createdAt: cur.createdAt,
          name: clean.name || cur.name,
          max: clean.max == null ? cur.max : clean.max,
          owner: cur.owner || clean.owner,
          blocked: rec.blocked ? clean.blocked : cur.blocked,
          ownerKey: clean.ownerKey || cur.ownerKey,
          bans: rec.bans ? clean.bans : cur.bans,
          ...(cur.tree && clean.tree ? { tree: rec.tree.records && rec.tree.records.length ? clean.tree : { ...clean.tree, records: cur.tree.records } } : {})
        })
      } else {
        if (state.rooms.length >= MAX_ROOMS) throw new Error('Too many saved rooms')
        state.rooms.push(clean)
      }
      await save()
      return snapshot()
    },
    async touch (id) {
      const r = find(id)
      if (r) { r.lastUsed = Date.now(); await save() }
      return snapshot()
    },
    async setOpen (id, open) {
      const r = find(id)
      if (r) { r.open = !!open; await save() }
      return snapshot()
    },
    async setMeta (id, { name, max }) {
      const r = find(id)
      if (r) {
        if (name) r.name = cleanRoomName(name)
        if (max) r.max = cleanMax(max)
        await save()
      }
      return snapshot()
    },
    async setBlocked (id, list) {
      const r = find(id)
      if (r) {
        r.blocked = cleanRecord({ ...r, blocked: list }).blocked
        await save()
      }
      return snapshot()
    },
    // the pinned owner key and the owner's signed ban list for this room
    async setOwnership (id, { ownerKey, bans }) {
      const r = find(id)
      if (r) {
        if (KEY_RE.test(ownerKey)) r.ownerKey = ownerKey
        if (bans !== undefined) r.bans = cleanBansRecord(bans)
        await save()
      }
      return snapshot()
    },
    // invite-tree room: new key / epoch / records
    async setTree (id, tree) {
      const r = find(id)
      const t = cleanTree(tree)
      if (r && r.kind === 'tree' && t && t.room === id) {
        r.tree = t
        await save()
      }
      return snapshot()
    },
    async forget (id) {
      state.rooms = state.rooms.filter((r) => r.id !== id)
      await save()
      return snapshot()
    }
  }
}
