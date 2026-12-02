// Room manager: several rooms open at once, one Hyperswarm + room core each.
//
// Every room has its own swarm (own keypair, own connections), so rooms are
// isolated from each other. Commands carry `room` (the room id from the
// room-opened event); every event the manager emits is tagged with `room`.
import { createRoom } from './room.mjs'
import { generateInvite, resolveJoin, parseInvite, looksLikeInvite } from './invite.mjs'

export function createRoomManager (opts = {}) {
  const emit = opts.emit || (() => {})
  const make = opts.createRoomImpl || createRoom
  const rooms = new Map() // id -> core room

  function tag (id) {
    return (ev, data = {}) => {
      emit(ev, { room: id, ...data })
      // a full room turned us away: tear this room down
      if (ev === 'room-full') setTimeout(() => close(id, 'full'), 50)
    }
  }

  function err (error, code) {
    emit('toast', { text: error, level: 'error' })
    emit('join-error', { error, code })
  }

  async function open (cmd) {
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
        testHooks: opts.testHooks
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
