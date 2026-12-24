// Room manager: several rooms open at once, one Hyperswarm + room core each.
//
// Every room has its own swarm (own keypair, own connections), so rooms are
// isolated from each other. Commands carry `room` (the room id from the
// room-opened event); every event the manager emits is tagged with `room`.
import { createRoom } from './room.mjs'
import { generateInvite, resolveJoin, parseInvite, looksLikeInvite } from './invite.mjs'
import { generateIdentity, identityFromSeed } from './identity.mjs'
import { makeGenesis, newRoomKey } from './tree.mjs'

export function createRoomManager (opts = {}) {
  const emit = opts.emit || (() => {})
  const make = opts.createRoomImpl || createRoom
  const rooms = new Map() // id -> core room
  const LIFECYCLE_CMDS = new Set(['create', 'join', 'leave', 'rotate-words', 'upgrade-room'])
  let lifecycleTail = Promise.resolve()
  function enqueueLifecycle (fn) {
    const run = lifecycleTail.then(fn, fn)
    lifecycleTail = run.then(() => {}, () => {})
    return run
  }

  // The long-lived device identity. The app passes it in (set-identity) from the
  // profile's storage; tests and tools get a temporary one.
  let identity = opts.identity || (opts.waitForIdentity ? null : generateIdentity())
  const identityWaiters = []
  let identityError = null
  const IDENTITY_LOAD_FAILED =
    'Could not load your saved device identity. The saved file was left unchanged. Try opening the room again. If another PearUp window is already open with this profile, close the extra window and start a second copy with npm run start:2 (or start:3, start:4).'
  // 0 (the default) means wait until set-identity arrives — do not mint a
  // temporary identity after a few seconds. Tests may pass identityWaitMs
  // to cover a delayed load without hanging.
  const identityWaitMs = opts.identityWaitMs ?? 0

  function failIdentity (reason) {
    if (identity) return
    identityError = reason ? String(reason).slice(0, 160) : 'identity load failed'
    emit('toast', { text: IDENTITY_LOAD_FAILED + (reason ? ' (' + reason + ')' : ''), level: 'error' })
    for (const w of identityWaiters.splice(0)) w()
  }

  function setIdentity (seedHex, error) {
    if (typeof seedHex === 'string' && /^[0-9a-f]{64}$/.test(seedHex)) {
      identity = identityFromSeed(Buffer.from(seedHex, 'hex'))
      identityError = null
      emit('identity', { id: identity.id })
      for (const w of identityWaiters.splice(0)) w()
      return
    }
    if (error) failIdentity(String(error).slice(0, 120))
  }

  async function ensureIdentity () {
    if (identity) return true
    if (!identityError) {
      await new Promise((resolve) => {
        identityWaiters.push(resolve)
        if (identityWaitMs > 0) {
          setTimeout(() => {
            if (identity || identityError) return
            failIdentity('timed out waiting for the saved identity')
          }, identityWaitMs).unref?.()
        }
      })
    }
    if (identity) return true
    const text = IDENTITY_LOAD_FAILED + (identityError ? ' (' + identityError + ')' : '')
    emit('join-error', { error: text, code: 'identity' })
    return false
  }

  function tag (id) {
    return (ev, data = {}) => {
      emit(ev, { room: id, ...data })
      // a full room turned us away: tear this room down
      if (ev === 'room-full') setTimeout(() => enqueueLifecycle(() => close(id, 'full')).catch(() => {}), 50)
      // the owner removed this device from the room
      if (ev === 'removed') setTimeout(() => enqueueLifecycle(() => close(id, 'removed')).catch(() => {}), 50)
      // the owner moved the room to new words: follow
      if (ev === 'rotate') enqueueLifecycle(() => migrate(id, data)).catch(() => {})
      // personal invite accepted, or the legacy room was upgraded: open the invite-tree room
      if (ev === 'admitted') enqueueLifecycle(() => moveToTree(id, data, 'admitted')).catch(() => {})
      if (ev === 'upgrade') enqueueLifecycle(() => moveToTree(id, data, 'upgraded')).catch(() => {})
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

  async function moveToTree (oldId, m, reason) {
    emit('room-rotating', { room: oldId, to: m.tree.room, reason })
    const ok = await open({
      cmd: 'join',
      tree: m.tree,
      nick: m.nick,
      name: m.name,
      max: m.max,
      owner: !!m.owner,
      ownerKey: m.tree.owner,
      bans: m.bans || undefined,
      blocked: m.blocked
    })
    if (ok === false) {
      emit('toast', { text: 'Opening the room failed. Try the invite again.', level: 'error' })
      return
    }
    await close(oldId, reason)
  }

  async function open (cmd) {
    if (!await ensureIdentity()) return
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

  function command (cmd) {
    if (!cmd || typeof cmd !== 'object') return Promise.resolve()
    if (LIFECYCLE_CMDS.has(cmd.cmd)) return enqueueLifecycle(() => runCommand(cmd))
    return runCommand(cmd)
  }

  async function runCommand (cmd) {
    switch (cmd.cmd) {
      case 'create': {
        if (cmd.type === 'tree') {
          // invite-tree room: a hidden room key and a signed genesis record; the
          // first personal invite is made right away
          if (!await ensureIdentity()) return
          const g = makeGenesis(identity, { name: cmd.name || '', nick: cmd.nick || '' })
          const tree = { room: g.b.room, key: newRoomKey(), epoch: 1, owner: identity.id, records: [g], prev: [] }
          const ok = await open({ ...cmd, cmd: 'join', tree, owner: true, ownerKey: identity.id })
          if (ok === false) return ok
          const room = rooms.get(tree.room)
          if (room) room.command({ cmd: 'invite-create', mode: cmd.strength === 'high' ? 'high' : 'standard' })
          return ok
        }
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
    close: (id, reason) => enqueueLifecycle(() => close(id, reason)),
    destroy: () => enqueueLifecycle(async () => { for (const id of [...rooms.keys()]) await close(id, 'shutdown') }),
    ids: () => [...rooms.keys()],
    get size () { return rooms.size }
  }
}
