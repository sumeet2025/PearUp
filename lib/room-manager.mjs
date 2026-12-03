// Room manager: several rooms open at once, one Hyperswarm + room core each.
//
// Every room has its own swarm (own keypair, own connections), so rooms are
// isolated from each other. Commands carry `room` (the room id from the
// room-opened event); every event the manager emits is tagged with `room`.
import { createRoom } from './room.mjs'
import { generateInvite, resolveJoin, parseInvite, looksLikeInvite } from './invite.mjs'
import { generateIdentity, identityFromSeed } from './identity.mjs'

export function createRoomManager (opts = {}) {
  const emit = opts.emit || (() => {})
  const make = opts.createRoomImpl || createRoom
  const rooms = new Map() // id -> core room

  // The long-lived device identity. The app passes it in (set-identity) from the
  // profile's storage; tests and tools get a temporary one.
  let identity = opts.identity || (opts.waitForIdentity ? null : generateIdentity())
  const identityWaiters = []
  const IDENTITY_FALLBACK =
    'Could not load your saved device identity, so this window is using a temporary one. Blocks and bans may not stick after a restart. If another PearUp window is already open with this profile, close the extra window and start a second copy with npm run start:2 (or start:3, start:4).'
  const identityWaitMs = opts.identityWaitMs ?? 8000

  function useTemporaryIdentity (reason) {
    if (identity) return
    identity = generateIdentity() // never block joining forever
    emit('toast', { text: IDENTITY_FALLBACK + (reason ? ' (' + reason + ')' : ''), level: 'error' })
    for (const w of identityWaiters.splice(0)) w()
  }

  function setIdentity (seedHex, error) {
    if (typeof seedHex === 'string' && /^[0-9a-f]{64}$/.test(seedHex)) {
      identity = identityFromSeed(Buffer.from(seedHex, 'hex'))
      emit('identity', { id: identity.id })
      for (const w of identityWaiters.splice(0)) w()
      return
    }
    if (error) useTemporaryIdentity(String(error).slice(0, 120))
  }
  async function ensureIdentity () {
    if (identity) return
    await new Promise((resolve) => {
      identityWaiters.push(resolve)
      setTimeout(() => {
        if (identity) return
        useTemporaryIdentity('timed out waiting for the saved identity')
      }, identityWaitMs).unref?.()
    })
  }

  function tag (id) {
    return (ev, data = {}) => {
      emit(ev, { room: id, ...data })
      // a full room turned us away: tear this room down
      if (ev === 'room-full') setTimeout(() => close(id, 'full'), 50)
      // the owner removed this device from the room
      if (ev === 'removed') setTimeout(() => close(id, 'removed'), 50)
      // the owner moved the room to new words: follow
      if (ev === 'rotate') migrate(id, data).catch(() => {})
    }
  }

  function err (error, code) {
    emit('toast', { text: error, level: 'error' })
    emit('join-error', { error, code })
  }

  async function migrate (oldId, m) {
    emit('room-rotating', { room: oldId, to: m.newId })
    const ok = await open({
      cmd: 'join',
      invite: m.invite,
      nick: m.nick,
      owner: !!m.owner,
      name: m.name,
      max: m.max,
      ownerKey: m.ownerKey,
      bans: m.bans || undefined,
      blocked: m.blocked,
      expectId: m.newId
    })
    if (ok === false) {
      emit('toast', { text: 'The room owner changed the room words, but moving to the new room failed. Ask the owner for the new words.', level: 'error' })
      return
    }
    await close(oldId, 'rotated')
  }

  async function open (cmd) {
    await ensureIdentity()
    const res = resolveJoin(cmd)
    if (!res.ok) return err(res.error, res.code)
    const id = res.id
    let room = rooms.get(id)
    if (room && room.joined) {
      emit('toast', { text: 'That room is already open.' })
      return room.command({ cmd: 'invite-show' })
    }
    if (!room) {
      room = make({
        emit: tag(id),
        swarmOptions: opts.swarmOptions || {},
        flushTimeout: opts.flushTimeout,
        testHooks: opts.testHooks,
        identity
      })
      rooms.set(id, room)
    }
    return room.command(cmd)
  }

  async function close (id, reason = 'left') {
    const room = rooms.get(id)
    if (!room) return
    rooms.delete(id)
    try { await room.destroy() } catch {}
    emit('room-closed', { room: id, reason })
  }

  function pick (cmd) {
    if (cmd.room && rooms.has(cmd.room)) return rooms.get(cmd.room)
    if (!cmd.room && rooms.size === 1) return [...rooms.values()][0]
    return null
  }

  async function command (cmd) {
    if (!cmd || typeof cmd !== 'object') return
    switch (cmd.cmd) {
      case 'create': {
        const inv = generateInvite(cmd.strength === 'high' ? 'high' : 'standard')
        return open({ ...cmd, cmd: 'join', invite: inv.phrase, owner: true })
      }
      case 'invite-check': {
        // cheap live validation while typing (no KDF)
        const text = String(cmd.text || '').slice(0, 600)
        if (!text.trim()) return emit('invite-check', { seq: cmd.seq, state: 'empty' })
        const r = parseInvite(text)
        return emit('invite-check', r.ok
          ? { seq: cmd.seq, state: 'ok', mode: r.mode, words: r.words.length }
          : { seq: cmd.seq, state: looksLikeInvite(text) ? 'error' : 'partial', error: r.error, code: r.code, index: r.index })
      }
      case 'set-identity':
        return setIdentity(cmd.seed, cmd.error)
      case 'join':
        return open(cmd)
      case 'leave':
        return close(cmd.room || (rooms.size === 1 ? [...rooms.keys()][0] : null))
      case 'state': {
        if (cmd.room) {
          const r = rooms.get(cmd.room)
          if (r) return r.command(cmd)
        }
        emit('rooms', { open: [...rooms.entries()].map(([id, r]) => ({ id, joined: r.joined })) })
        for (const r of rooms.values()) r.command({ cmd: 'state' })
        return
      }
      default: {
        const r = pick(cmd)
        if (r) return r.command(cmd)
      }
    }
  }

  return {
    command,
    close,
    destroy: async () => { for (const id of [...rooms.keys()]) await close(id, 'shutdown') },
    ids: () => [...rooms.keys()],
    get size () { return rooms.size }
  }
}
