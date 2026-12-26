/*
 * PearUp room core — all P2P networking and protocol logic.
 *
 * Runtime-agnostic (Bare worker in the app, Node in tests). The caller
 * supplies `emit(ev, data)` for UI events and optional Hyperswarm options
 * (e.g. a local testnet `bootstrap`).
 *
 *   - Hyperswarm rooms (Room Code -> 32-byte topic, see topic.mjs)
 *   - presence/roster gossip
 *   - chat gossip
 *   - call participation state + WebRTC signal routing
 *   - host-authoritative "Blitz Quiz"
 *   - two-player chess (no host: both peers validate every move)
 *
 * One wire connection carries every channel. Messages are JSON envelopes:
 *   { ch: 'sys' | 'chat' | 'call' | 'game' | 'chess', t: <subtype>, uid?, to?, ... }
 */

import Hyperswarm from 'hyperswarm'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { ChessSession } from './chess-session.mjs'
import { resolveJoin, roomLabel, generateInvite, deriveInviteKeys, inviteLink } from './invite.mjs'
import {
  evaluateTree, acceptRecord, recordId, makeRecord, makeGenesis, makeInviteNote, makeJoin, treeView, logHeads,
  activeNotes, canInvite as treeCanInvite, canReport as treeCanReport, hasAuthority, mayRekey, signRekey, verifyRekey, signUpgrade, verifyUpgrade,
  roomKeys, newRoomKey, keyHash, recordsDigest, roomIdFor, verifyRecord, makeReport, pruneCandidates, openReportCount, reportActions, cleanRules, DEFAULT_RULES, DEFAULT_POLICY, MAX_RECORDS, INVITE_TTL, GROUP_TTL, GROUP_MAX_USES, cleanGroupLabel, noteFull
} from './tree.mjs'
import {
  generateIdentity, signHello, verifyHello, signBans, verifyBans, signRotate, verifyRotate, signPresence, verifyPresence, signWire, verifyWire, IDENT_RE
} from './identity.mjs'
import { makeProof, verifyProof } from './auth.mjs'
import {
  validateEnvelope, cleanNick, cleanRoomName, cleanMax, cleanBanList, MAX_BANS,
  MAX_LINE_BYTES, MAX_CHAT, DEFAULT_MAX_MEMBERS, MAX_MEMBERS, MAX_RECS_PER_MSG
} from './protocol.mjs'


// ------------------------------------------------------------- constants
const ROSTER_INTERVAL = 5000 // heartbeat period for roster gossip
const ROSTER_TTL = 15000 // a roster report is fresh for this long
const TOMBSTONE_TTL = 60000
const LOST_TTL = 90000 // a peer whose connection dropped stays listed as offline (reconnecting) this long
const LIVENESS_TIMEOUT = 30000 // a connection that has been silent this long is considered dead
const MAX_PLAYERS = 4
const Q_TOTAL = 5 // questions per match
const Q_TIME = 20000 // ms per question
const REVEAL_TIME = 6000 // ms on the reveal screen
// connection hardening
const SPENT_GRACE = 10 * 60 * 1000 // an invite that was just used is still recognised for this long, so a late joiner is turned away quietly
const AUTH_TIMEOUT = 8000 // a peer must prove the room secret within this long
const RATE_BURST = 120 // token bucket: messages a peer may send in a burst
const RATE_PER_SEC = 60 // ... and sustained per second
const RATE_DROP_LIMIT = 150 // dropped messages (per window) before the peer is cut off
const RATE_WINDOW = 10000
const STRIKE_LIMIT = 15 // malformed messages (per window) before the peer is cut off
const MAX_REPORTS = 256 // cap on gossiped-state tables (anti memory-growth)
// invite-tree rooms
const MAX_PREV = 3 // previous room keys still announced so members who missed a key change can catch up
const MAX_GATES = 32 // open invites one member serves at once
const SIDE_TTL = 20000 // invite / catch-up connections are closed after this long
const GATE_FAILS_PER_KEY = 3 // wrong proofs from one connection key before it is refused for the session
const GATE_LOCK_FAILS = 10 // wrong proofs (per window) before this device stops serving invites for a while
const GATE_LOCK_WINDOW = 10 * 60 * 1000
const GATE_LOCK_TIME = 10 * 60 * 1000
// After the DHT flush, how long a words/link joiner looks for someone who can let
// it in: an invite gate (personal invite) or a member of a shared-words room.
// Nothing answering in that time means no room is opened.
const LOBBY_WAIT = 15000
const INVITE_UNUSABLE = 'This invite was already used, has expired, or isn\'t valid. Ask for a new one.'
const ADMIT_WAIT = 20000
const CLOCK_SKEW = 5 * 60 * 1000
const hex = (buf) => b4a.toString(buf, 'hex')


export function createRoom (opts = {}) {
  const emit = opts.emit || (() => {})
  const swarmOptions = opts.swarmOptions || {}
  const FLUSH_TIMEOUT = opts.flushTimeout ?? 8000

  // ---------------------------------------------------------------- state
  let swarm = null
  let discovery = null
  let joined = false
  let connecting = false
  let roomId = null // short non-secret label of the topic
  let roomKind = null // 'invite' | 'short'
  let roomMode = null // 'standard' | 'high' (invites)
  let roomSecretText = null // invite phrase or short code (for the UI to save/show)
  let roomName = ''
  let roomMax = null // member limit, null until known
  let isOwner = false
  let roomSecret = null // 32-byte key; membership is proven with it
  let nick = null
  let topic = null

  const selfId = b4a.toString(crypto.randomBytes(8), 'hex')
  // Long-lived device identity (shared by all rooms of this app profile).
  const identity = opts.identity || generateIdentity()
  const selfIdent = identity.id
  let ownerIdent = null // identity key of the room owner (the creator); learned from the room, pinned once
  let bans = null // { list, sig }: the owner-signed ban list in force
  const bannedApps = new Set() // appIds (this session) whose identity is banned
  const identOf = new Map() // appId -> device identity proven in the handshake
  // appId -> device identity from the member's signed roster self-report. Used for
  // display (owner badge) and for owner actions on members we are not directly
  // connected to; never used to drop or refuse traffic.
  const gossipIdent = new Map()
  const signedPeers = new Set() // appIds known to sign wire envelopes
  const blockedNoise = new Map() // session-only connection keys we refuse -> the identity they belong to (or null)

  // ---- invite-tree rooms (v4): hidden room key + replicated invite tree
  let tree = null // { room, key, epoch, prev: [{ epoch, topic, secret }], records: Map, st, rekey, upgrade }
  const side = new Map() // noiseId -> authenticated non-member connections (invite gate, catch-up)
  const extraTopics = new Map() // topicHex -> { discovery, kind: 'prev' | 'gate' }
  let gateLockUntil = 0
  let authFails = [] // timestamps of wrong proofs while invites are served
  const failsByKey = new Map()
  let lobby = null // words joiner: { keys, ticket, offer, rec, recs, done, refused, wake }
  let saveTimer = null
  let gateTimer = null

  const conns = new Map() // noiseId -> authenticated { socket, noiseId, appId, nick }
  const pending = new Map() // noiseId -> connections that haven't proven the room secret yet
  const blockedKeys = new Map() // device identity (or connection key) -> { nick, reason, ts }  (local block list)
  const blockedApps = new Set() // appIds whose messages and roster entries we ignore
  let lastSecurityEmit = 0
  const shunned = (appId) => blockedApps.has(appId) || bannedApps.has(appId)
  let turnedAway = false // told "room full": stay quiet while we leave (no "X left" noise)
  let admitted = false // some member has listed us in its roster (so "room full" no longer applies)
  const seen = new Set() // gossip dedup
  const reports = new Map() // reporterId -> { members: [member], ts }
  const tombstones = new Map() // peerId -> ts (explicit "leaving" notices)
  const lost = new Map() // peerId -> { ts }: connection dropped without a goodbye (shown offline, not counted)
  let rosterTimer = null

  const myCall = { inCall: false, kind: null }
  const knownEntries = new Map() // peerId -> latest self-reported member entry

  let game = null // active/last game (host runs the machine, clients mirror)

  // chess: no host — both players validate every move (see chess-session.mjs)
  let chess = null // ChessSession for the current/last game
  let chessInvite = null // incoming challenge { gameId, from, nick, white, black }
  let chessPending = null // outgoing challenge { gameId, to, nick, white, black }
  let hostTimer = null

  let lastRosterJson = ''
  let lastCallJson = ''


  function toast (text, level = 'info') {
    emit('toast', { text, level })
  }

  // ------------------------------------------------------------- helpers
  function rid () {
    return b4a.toString(crypto.randomBytes(8), 'hex')
  }

  function seenAdd (uid) {
    seen.add(uid)
    if (seen.size > 8000) seen.clear() // cheap cap; rooms are tiny
  }

  function now () {
    return Date.now()
  }

  // --------------------------------------------------------- swarm / rooms
  function ensureSwarm () {
    if (swarm) return swarm
    const userFirewall = swarmOptions.firewall
    swarm = new Hyperswarm({
      ...swarmOptions,
      // refuse blocked public keys before any connection is made
      firewall: (key, payload) => {
        const hex = b4a.toString(key, 'hex')
        if (blockedKeys.has(hex) || blockedNoise.has(hex)) return true
        return userFirewall ? userFirewall(key, payload) : false
      }
    })
    swarm.on('connection', (socket, info) => {
      try { onConnection(socket, info) } catch { try { socket.destroy() } catch {} }
    })
    swarm.on('error', () => {})
    return swarm
  }

  function joinFail (error, code) {
    toast(error, 'error')
    emit('join-error', { error, code })
    return false
  }

  async function joinRoom (cmd) {
    cmd = cmd || {}
    const name = String(cmd.nick || '').trim().slice(0, 32)
    if (!name) return joinFail('Enter a nickname first.', 'nick')

    const res = resolveJoin(cmd)
    if (!res.ok) return joinFail(res.error, res.code)
    const { keys, kind, mode, secretText } = res
    if (cmd.expectId && res.id !== cmd.expectId) return joinFail('That key change notice does not match the new room words.', 'rotate-mismatch')
    if (opts.testHooks && cmd._secretOverride) keys.secret = crypto.hash(b4a.from(String(cmd._secretOverride)))

    if (joined || connecting) await leaveRoom({ silent: true })

    ensureSwarm()
    roomId = kind === 'tree' ? res.id : roomLabel(keys.topic)
    roomKind = kind
    roomMode = mode
    roomSecretText = secretText
    roomSecret = keys.secret
    nick = name
    isOwner = cmd.owner === true
    roomName = cleanRoomName(cmd.name)
    roomMax = isOwner ? cleanMax(cmd.max == null ? DEFAULT_MAX_MEMBERS : cmd.max) : (cmd.max != null ? cleanMax(cmd.max) : null)
    ownerIdent = isOwner ? selfIdent : null
    bans = null
    tree = null
    lobby = null
    if (kind === 'tree') setupTree(cmd.tree)
    else if (kind === 'invite' && !isOwner && cmd.saved !== true) lobby = { keys, ticket: res.ticket || null, offer: null, rec: null, recs: new Map(), done: false, refused: null, wake: null }
    applyPersisted(cmd, { quiet: true })
    connecting = true
    pushStatus()

    try {
      topic = keys.topic
      // words that are being looked up (lobby) announce as server and client,
      // so a looker reaches a member of an old shared-words room whichever side
      // connected first. Their hello says they are still looking (lb), so two
      // lookers do not mistake each other for a member of a room (see
      // hasEstablishedPeer).
      discovery = swarm.join(topic, { server: true, client: true })
      if (tree) for (const p of tree.prev) joinExtra(p.topic, 'prev', { server: true, client: true })
    } catch (err) {
      connecting = false
      topic = null
      discovery = null
      pushStatus()
      throw err
    }
    try {
      // don't hang forever when the DHT is unreachable — announces keep
      // retrying in the background, so join the room regardless
      await Promise.race([
        discovery.flushed(),
        new Promise((resolve) => setTimeout(resolve, FLUSH_TIMEOUT))
      ])
    } catch {}

    // Words that belong to a personal invite: an online member answers as an
    // invite gate and hands over the hidden room key. The manager then opens
    // the real room, so this one never shows up as a room of its own.
    if (lobby) {
      await waitLobby()
      if (lobby && lobby.done) return true // admitted into the invite-tree room by the manager
      if (!connecting) return false // left while waiting
      // an old shared-words room: a member of it answered on the topic of these
      // words. Someone who is still looking themselves does not count, and
      // neither does a gate that answered but did not admit us.
      if (!hasEstablishedPeer()) {
        // the words of a personal invite also derive a meeting point. Opening a
        // room there would be a new, empty room with a different name.
        const why = lobby.refused
        await leaveRoom({ silent: true })
        return joinFail(why ? refusalText(why) : INVITE_UNUSABLE, 'invite-unusable')
      }
      lobby = null
    }

    connecting = false
    joined = true

    // we moved here (or reopened) with a saved ban list that bans this device
    if (bans && isBanned(selfIdent) && !iAmOwner()) selfRemoved()

    reports.set(selfId, { members: ownReportMembers(), ts: now() })
    rosterTimer = setInterval(onRosterTick, ROSTER_INTERVAL)
    recomputeRoster()

    pushStatus()
    emit('room-opened', openedInfo())
    emitRoomState()
    if (blockedKeys.size) emitBlocked()
    if (bans) emit('bans', { list: bans.list.bans, seq: bans.list.seq })
    if (tree) {
      recomputeTree()
      gateTimer = setInterval(() => { try { updateGates() } catch {} }, 30000)
      scheduleSave()
    }
    toast(`Joined ${roomName ? '"' + roomName + '"' : 'the room'}.`)
    return true
  }

  // Peers on this topic that are members of a room here (they said hello without
  // the "still looking" flag). Gates are side connections, not in `conns`.
  function hasEstablishedPeer () {
    for (const rec of conns.values()) if (rec.appId && !rec.looker && !rec.rejected && !rec.closed) return true
    return false
  }

  function waitLobby () {
    return new Promise((resolve) => {
      let timer = null
      const check = () => {
        if (!lobby || lobby.done || lobby.refused || !connecting) return finish()
        if (!lobby.rec && hasEstablishedPeer()) return finish() // members of a shared-words room answered
        if (lobby.rec) { // a gate answered: wait for the ticket
          clearTimeout(timer)
          timer = setTimeout(finish, ADMIT_WAIT)
        }
      }
      const finish = () => { clearTimeout(timer); if (lobby) lobby.wake = null; resolve() }
      if (lobby) lobby.wake = check
      timer = setTimeout(() => { if (!lobby || !lobby.rec) finish() }, hasEstablishedPeer() ? 0 : LOBBY_WAIT)
      check()
    })
  }

  // A refusal from a gate, in the words the person joining should read.
  function refusalText (why) {
    if (/clock/i.test(why)) return 'Your device clock is more than 5 minutes off. Fix the time and try again.'
    if (/already used|expired|cancelled|no longer|not served/i.test(why)) return INVITE_UNUSABLE
    return 'This invite could not be used: ' + why + '.'
  }

  function openedInfo () {
    return {
      id: roomId,
      name: roomName,
      max: roomMax,
      owner: isOwner,
      kind: roomKind,
      mode: roomMode,
      invite: roomSecretText,
      ownerKey: ownerIdent,
      iAmOwner: iAmOwner(),
      bans: bans ? { list: bans.list, sig: bans.sig } : null,
      tree: tree ? treeSaveData() : null
    }
  }

  async function leaveRoom (opts = {}) {
    if (!joined && !connecting) return

    if (game && game.isHost && isGameRunning()) endGame('host left the room')

    try {
      gossip({ ch: 'sys', t: 'leaving', from: selfId, ts: now() })
    } catch {}

    if (rosterTimer) {
      clearInterval(rosterTimer)
      rosterTimer = null
    }
    clearHostTimer()

    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; if (tree && joined) emit('tree-save', { tree: treeSaveData() }) }
    if (gateTimer) { clearInterval(gateTimer); gateTimer = null }
    for (const h of [...extraTopics.keys()]) await leaveExtra(h)

    try {
      if (topic) await swarm.leave(topic)
    } catch {}
    try {
      if (discovery) await discovery.destroy()
    } catch {}

    for (const rec of [...conns.values(), ...pending.values(), ...side.values()]) {
      try { rec.socket.destroy() } catch {}
    }

    conns.clear()
    pending.clear()
    side.clear()
    tree = null
    lobby = null
    authFails = []
    failsByKey.clear()
    admitted = false
    turnedAway = false
    ownerIdent = null
    bans = null
    bannedApps.clear()
    identOf.clear()
    gossipIdent.clear()
    signedPeers.clear()
    roomSecret = null
    roomName = ''
    roomMax = null
    isOwner = false
    roomId = null
    roomKind = null
    roomMode = null
    roomSecretText = null
    reports.clear()
    tombstones.clear()
    lost.clear()
    knownEntries.clear()
    seen.clear()
    myCall.inCall = false
    myCall.kind = null
    game = null
    chess = null
    chessInvite = null
    chessPending = null
    discovery = null
    topic = null
    joined = false
    connecting = false
    lastRosterJson = ''
    lastCallJson = ''

    pushStatus()
    emit('peers', { peers: [] })
    emit('call', { participants: [] })
    emit('game', { state: null })
    pushChess()
    if (!opts.silent) toast('Left the room.')
  }

  // Security events are shown to the user, but throttled so a flood of bad
  // peers can't flood the UI.
  function security (kind, detail = {}) {
    const t = now()
    if (t - lastSecurityEmit < 1000) return
    lastSecurityEmit = t
    emit('security', { kind, ...detail })
  }

  function blockKey (noiseId, nickName, reason, ident = null) {
    // a known device is blocked by its identity (survives rejoin / new name / new connection key);
    // the connection key is refused for this session as well
    blockedNoise.set(noiseId, ident || null)
    blockedKeys.set(ident || noiseId, { nick: nickName || 'peer', reason, ts: now() })
    emitBlocked()
  }

  function emitBlocked () {
    emit('blocked', {
      list: [...blockedKeys.entries()].map(([key, v]) => ({ key, nick: v.nick, reason: v.reason, ts: v.ts }))
    })
  }

  // Drop a connection; optionally remember its key so it can't reconnect.
  function cutOff (rec, reason, { block = false } = {}) {
    clearSync(rec)
    if (block) blockKey(rec.noiseId, rec.nick, reason, rec.ident)
    try { rec.socket.destroy() } catch {}
  }

  function onConnection (socket, peerInfo) {
    const noiseId = b4a.toString(peerInfo.publicKey, 'hex')
    if (!joined && !connecting) return void socket.destroy()
    if (blockedKeys.has(noiseId) || blockedNoise.has(noiseId)) return void socket.destroy()
    const handshakeHash = socket.handshakeHash
    if (!roomSecret || !handshakeHash || !socket.publicKey || !socket.remotePublicKey) {
      return void socket.destroy() // fail closed: can't bind a proof to this connection
    }

    const rec = {
      socket,
      noiseId,
      appId: null,
      nick: null,
      authed: false,
      closed: false,
      lastSeen: now(),
      tokens: RATE_BURST,
      tokenTs: now(),
      dropped: 0,
      strikes: 0,
      windowTs: now()
    }
    const old = pending.get(noiseId)
    if (old) { try { old.socket.destroy() } catch {} }
    pending.set(noiseId, rec)

    const authTimer = setTimeout(() => {
      if (!rec.authed) {
        security('auth-timeout', { peer: noiseId.slice(0, 8) })
        cutOff(rec, 'auth-timeout')
      }
    }, AUTH_TIMEOUT)

    let buf = b4a.alloc(0)
    socket.on('data', (chunk) => {
      try {
        buf = buf.length ? b4a.concat([buf, chunk]) : b4a.from(chunk)
        let i
        while ((i = buf.indexOf(10)) !== -1) {
          const lineBuf = buf.subarray(0, i)
          buf = buf.subarray(i + 1)
          if (lineBuf.length > MAX_LINE_BYTES) {
            security('oversized', { peer: noiseId.slice(0, 8), nick: rec.nick })
            return cutOff(rec, 'oversized', { block: true })
          }
          if (lineBuf.length === 0) continue
          if (!onLine(rec, lineBuf)) return
        }
        if (buf.length > MAX_LINE_BYTES) {
          // a "line" that never ends: refuse to buffer it
          security('oversized', { peer: noiseId.slice(0, 8), nick: rec.nick })
          buf = b4a.alloc(0)
          cutOff(rec, 'oversized', { block: true })
        }
      } catch {
        // never let a peer's bytes take the worker down
        try { socket.destroy() } catch {}
      }
    })

    const drop = () => {
      clearTimeout(authTimer)
      rec.closed = true
      clearSync(rec)
      if (pending.get(noiseId) === rec) pending.delete(noiseId)
      if (side.get(noiseId) === rec) { side.delete(noiseId); clearTimeout(rec.sideTimer) }
      if (conns.get(noiseId) !== rec) return
      conns.delete(noiseId)
      if (joined && !turnedAway && rec.appId && !rec.rejected && !findConnByAppId(rec.appId) && !tombstones.has(rec.appId)) {
        // no goodbye: keep them listed as offline ("reconnecting") instead of
        // silently pretending they are still here, or that they never existed
        reports.delete(rec.appId)
        lost.set(rec.appId, { ts: now() })
      }
      if (joined) {
        // our next heartbeat drops this peer; gossip immediately for snappy UX
        try { publishRoster(); recomputeRoster() } catch {}
      }
    }
    socket.on('close', drop)
    socket.on('error', () => {})

    // Prove we hold the room secret, bound to this exact connection.
    try {
      sendRaw(socket, authMessage(socket))
    } catch {}
    rec.clearAuthTimer = () => clearTimeout(authTimer)
  }

  function sendRaw (socket, msg) {
    try { socket.write(JSON.stringify(msg) + '\n') } catch {}
  }

  // Returns false when the connection was cut off.
  function onLine (rec, lineBuf) {
    // flood control: token bucket per peer (cost grows with message size)
    const t = now()
    rec.lastSeen = t
    if (t - rec.windowTs > RATE_WINDOW) {
      rec.windowTs = t
      rec.dropped = 0
      rec.strikes = 0
    }
    rec.tokens = Math.min(RATE_BURST, rec.tokens + ((t - rec.tokenTs) / 1000) * RATE_PER_SEC)
    rec.tokenTs = t
    const cost = 1 + Math.floor(lineBuf.length / 4096)
    if (rec.tokens < cost) {
      if (++rec.dropped > RATE_DROP_LIMIT) {
        security('flood', { peer: rec.noiseId.slice(0, 8), nick: rec.nick })
        cutOff(rec, 'flood', { block: true })
        return false
      }
      return true // drop silently
    }
    rec.tokens -= cost

    const strike = (why) => {
      if (++rec.strikes >= STRIKE_LIMIT) {
        security('malformed', { peer: rec.noiseId.slice(0, 8), nick: rec.nick, why })
        cutOff(rec, 'malformed', { block: rec.authed })
        return false
      }
      return true
    }

    let raw
    try {
      raw = JSON.parse(b4a.toString(lineBuf))
    } catch {
      return strike('json')
    }

    // ---- not yet authenticated: the only acceptable message is the proof
    if (!rec.authed) {
      if (!raw || raw.ch !== 'auth' || raw.t !== 'proof') {
        security('unauthenticated', { peer: rec.noiseId.slice(0, 8) })
        cutOff(rec, 'unauthenticated')
        return false
      }
      const cls = classifyProof(rec, raw)
      if (cls && cls.kind === 'spent') {
        // proved the words of an invite that is already used: turn it away without a warning
        // (the joiner was admitted by another member) and without counting it as a wrong guess
        cutOff(rec, 'spent-invite')
        return false
      }
      if (!cls) {
        onAuthFail(rec)
        security('wrong-secret', { peer: rec.noiseId.slice(0, 8) })
        cutOff(rec, 'wrong-secret')
        return false
      }
      rec.authed = true
      if (rec.clearAuthTimer) rec.clearAuthTimer()
      pending.delete(rec.noiseId)
      rec.cls = cls.kind
      if (cls.kind !== 'peer') {
        // invite gate / catch-up: never a room member connection
        rec.clsInfo = cls
        side.set(rec.noiseId, rec)
        rec.sideTimer = setTimeout(() => cutOff(rec, 'side-timeout'), SIDE_TTL)
        sendHello(rec)
        return true
      }
      // the same device reconnecting replaces its old (possibly half-dead) link
      const prev = conns.get(rec.noiseId)
      if (prev && prev !== rec) {
        conns.delete(rec.noiseId)
        try { prev.socket.destroy() } catch {}
      }
      conns.set(rec.noiseId, rec)
      sendHello(rec)
      if (lobby && lobby.wake) lobby.wake()
      return true
    }

    if (raw && raw.ch === 'auth') return true // duplicate proof: ignore
    if (rec.rejected) return true // turned away (room full): ignore everything

    const msg = validateEnvelope(raw)
    if (!msg) return strike('schema')
    // self-heal: a live, greeted connection must always be in the table, or the
    // peer would chat to us while missing from the participants list
    if (rec.cls === 'peer' && rec.appId && !rec.rejected && !rec.closed && conns.get(rec.noiseId) !== rec) {
      conns.set(rec.noiseId, rec)
      lost.delete(rec.appId)
      try { publishRoster(); recomputeRoster() } catch {}
    }
    try {
      onWire(rec, msg)
    } catch (err) {
      security('handler-error', { message: String((err && err.message) || err).slice(0, 80) })
    }
    return true
  }

  // Identify ourselves (and share room name / limit) on the verified connection.
  function sendHello (rec) {
    sendConn(rec, {
      ch: 'sys',
      t: 'hello',
      id: selfId,
      wsig: 1,
      // who we are across sessions, signed for this exact connection
      ipk: selfIdent,
      isig: signHello(identity, rec.socket.handshakeHash, rec.socket.publicKey, rec.socket.remotePublicKey, selfId),
      ...(ownerIdent ? { own: ownerIdent } : {}),
      nick,
      ...(roomName ? { name: roomName } : {}),
      ...(roomMax ? { max: roomMax } : {}),
      // still looking for the room behind these words: not a member of anything yet
      ...(lobby && !joined ? { lb: true } : {})
    })
  }

  // ------------------------------------------------------- wire primitives
  function sendConn (rec, msg) {
    try {
      rec.socket.write(JSON.stringify(msg) + '\n')
    } catch {}
  }

  function findConnByAppId (appId) {
    for (const rec of conns.values()) {
      if (rec.appId === appId) return rec
    }
    return null
  }

  function maybeSignWire (msg) {
    if (!roomId || !msg || msg.from !== selfId || msg.wsig) return
    msg.wipk = selfIdent
    msg.wsig = signWire(identity, roomId, msg)
  }

  // Broadcast to every connection (except `except`), with dedup uid.
  function gossip (msg, except = null) {
    if (!msg.uid) msg.uid = rid()
    maybeSignWire(msg)
    seenAdd(msg.uid)
    for (const rec of conns.values()) {
      if (rec !== except) sendConn(rec, msg)
    }
  }

  // Target one peer; direct connection when possible, flood as fallback.
  function sendTo (appId, msg, except = null) {
    if (!msg.uid) msg.uid = rid()
    maybeSignWire(msg)
    seenAdd(msg.uid)
    const direct = findConnByAppId(appId)
    if (direct && direct !== except) {
      sendConn(direct, msg)
      return
    }
    for (const rec of conns.values()) {
      if (rec !== except) sendConn(rec, msg)
    }
  }

  function adoptMeta (msg) {
    let changed = false
    if (!roomName && msg.name) { roomName = msg.name; changed = true }
    if (!roomMax && msg.max) { roomMax = msg.max; changed = true }
    if (changed) {
      pushStatus()
      emit('room-meta', { name: roomName, max: roomMax })
    }
  }

  // The peer must prove it holds the device identity it names, on this connection.
  function checkHello (rec, msg) {
    if (msg.id === selfId || shunned(msg.id)) { cutOff(rec, 'blocked'); return false }
    if (!verifyHello(msg.ipk, msg.isig, rec.socket.handshakeHash, rec.socket.remotePublicKey, rec.socket.publicKey, msg.id)) {
      security('bad-identity', { peer: rec.noiseId.slice(0, 8) })
      cutOff(rec, 'bad-identity')
      return false
    }
    rec.ident = msg.ipk
    if (opts.testHooks && opts.testHooks.refuseIdent && opts.testHooks.refuseIdent.has(rec.ident)) { cutOff(rec, 'test-partition'); return false }
    return true
  }

  function onHello (rec, msg) {
    if (!checkHello(rec, msg)) return
    // Owner-banned: refuse everything, and tell them why (signed, so it can't be faked)
    if (isBanned(rec.ident)) return removeBannedConn(rec)
    // Blocked on this device: a returning device (new name, new connection key) is still refused
    if (blockedKeys.has(rec.ident)) {
      blockedNoise.set(rec.noiseId, rec.ident)
      return cutOff(rec, 'blocked')
    }
    learnOwner(msg.own, rec)
    const known = knownEntries.get(msg.id)
    // Only members who are actually online count: a device that dropped (or
    // left) frees its slot, and the same device coming back never counts twice.
    // A newcomer who has not been admitted yet must not turn others away.
    if ((isOwner || admitted) && roomMax && !known && !lost.has(msg.id) && !rosterHas(msg.id) && computeRoster().length >= roomMax) {
      rec.rejected = true
      sendConn(rec, { ch: 'sys', t: 'full', max: roomMax, name: roomName })
      if (conns.get(rec.noiseId) === rec) conns.delete(rec.noiseId)
      setTimeout(() => { try { rec.socket.end() } catch {} ; try { rec.socket.destroy() } catch {} }, 300)
      toast('Turned away a new member: the room is full.')
      return
    }
    rec.appId = msg.id
    rec.nick = msg.nick
    rec.looker = msg.lb === true // the other side is still looking for a room itself
    identOf.set(msg.id, rec.ident)
    if (msg.wsig === 1) signedPeers.add(msg.id)
    lost.delete(msg.id)
    adoptMeta(msg)
    // remember the newest self-report we have for this peer
    if (knownEntries.size < MAX_REPORTS || known) {
      knownEntries.set(rec.appId, {
        id: rec.appId,
        nick: rec.nick,
        inCall: known ? !!known.inCall : false,
        kind: known ? known.kind : null
      })
    }
    // the newcomer gets the current ban list so it is enforced from the first message
    if (bans) sendConn(rec, { ch: 'sys', t: 'bans', list: bans.list, sig: bans.sig })
    if (lobby && lobby.wake) lobby.wake() // a member of a shared-words room may have said hello
    // invite tree: compare record sets; the side that differs sends its records
    if (tree) sendConn(rec, { ch: 'tree', t: 'have', n: tree.records.size, h: recordsDigest(tree.records.keys()), d: 1 })
    publishRoster() // let the newcomer learn the roster fast
    recomputeRoster()
  }

  function onWire (rec, msg) {
    if (!msg || typeof msg !== 'object' || !msg.ch) return

    // nothing but the hello (which carries the device identity) is accepted first, so
    // bans and blocks cannot be dodged by skipping the identity step
    if (!rec.ident && !(msg.ch === 'sys' && msg.t === 'hello')) {
      security('no-hello', { peer: rec.noiseId.slice(0, 8) })
      return cutOff(rec, 'no-hello')
    }

    // invite gate / catch-up connections have their own small protocol
    if (rec.cls && rec.cls !== 'peer') return onSideWire(rec, msg)

    // hello is connection-scoped, never deduped or forwarded
    if (msg.ch === 'sys' && msg.t === 'hello') return onHello(rec, msg)

    if (msg.ch === 'tree') return onTreeWire(rec, msg)
    if (msg.ch === 'gate') return // never on a member connection
    if (msg.ch === 'sys' && (msg.t === 'rekey' || msg.t === 'upgrade')) {
      if (msg.uid) {
        if (seen.has(msg.uid)) return
        seenAdd(msg.uid)
      }
      const ok = msg.t === 'rekey' ? onRekey(msg) : onUpgradeNotice(msg)
      // forwarded only when it checked out, and never to a banned device
      if (ok) for (const r of conns.values()) if (r !== rec && !(r.ident && isBanned(r.ident))) sendConn(r, msg)
      return
    }

    if (msg.ch === 'sys' && msg.t === 'removed') return onRemoved(msg)
    if (msg.ch === 'sys' && (msg.t === 'bans' || msg.t === 'rotate')) {
      // owner-signed, flooded to members; forwarded only when it checked out
      if (msg.uid) {
        if (seen.has(msg.uid)) return
        seenAdd(msg.uid)
      }
      const ok = msg.t === 'bans' ? onBans(msg) : onRotateNotice(msg)
      if (ok) for (const r of conns.values()) if (r !== rec) sendConn(r, msg)
      return
    }

    if (msg.ch === 'sys' && msg.t === 'full') {
      // only a not-yet-admitted newcomer acts on this
      if (joined && !admitted && !turnedAway) {
        turnedAway = true
        // one message only: the app shows the helpful "is full" notice for this event
        emit('room-full', { name: msg.name || roomName, max: msg.max })
        Promise.resolve().then(() => leaveRoom({ silent: true })).catch(() => {})
      }
      return
    }

    const sender = typeof msg.from === 'string'
      ? msg.from
      : (msg.ch === 'game' && msg.t === 'start' && typeof msg.host === 'string' ? msg.host : null)
    if (sender) {
      if (sender === selfId || shunned(sender)) return
      // Direct-connection spoofing guard: if we have a direct connection to the
      // claimed sender, envelopes from them must arrive on that connection.
      const direct = findConnByAppId(sender)
      if (direct && direct !== rec) return
      // Wire signature check: new builds sign every envelope with their device
      // identity key. Older builds without wsig are still accepted unless this
      // peer already advertised/used wire signing (preventing downgrade).
      const knownIdent = identOf.get(sender) || gossipIdent.get(sender) || (direct && direct.ident) || null
      if (msg.wsig != null || msg.wipk != null) {
        if (typeof msg.wsig !== 'string' || typeof msg.wipk !== 'string') return
        if (knownIdent && msg.wipk !== knownIdent) return
        if (!verifyWire(msg.wipk, msg.wsig, roomId, msg)) return
        signedPeers.add(sender)
      } else if (signedPeers.has(sender)) {
        return
      }
    }

    if (msg.uid) {
      if (seen.has(msg.uid)) return
      seenAdd(msg.uid)
    }

    // targeted message for someone else -> route it onward
    if (msg.to && msg.to !== selfId) {
      const direct = findConnByAppId(msg.to)
      if (direct && direct !== rec) sendConn(direct, msg)
      else if (!direct) {
        for (const r of conns.values()) if (r !== rec) sendConn(r, msg)
      }
      return
    }

    handleWire(rec, msg)

    // rebroadcast floods so the whole room eventually sees every message
    if (!msg.to) {
      for (const r of conns.values()) {
        if (r !== rec) sendConn(r, msg)
      }
    }
  }

  function handleWire (rec, msg) {
    switch (msg.ch) {
      case 'sys':
        if (msg.t === 'roster') onRosterReport(msg)
        else if (msg.t === 'leaving') onLeaving(msg)
        break
      case 'chat':
        if (msg.t === 'msg') onChatMessage(msg)
        break
      case 'call':
        if (msg.t === 'signal') emit('signal', { from: msg.from, data: msg.data })
        break
      case 'game':
        if (msg.g === 'chess') onChessWire(rec, msg)
        else onGameWire(msg)
        break
    }
  }

  // ----------------------------------------------- identity, owner, bans
  function iAmOwner () {
    return !!ownerIdent && ownerIdent === selfIdent
  }

  function isBanned (ident) {
    if (!ident) return false
    if (bans && bans.list.bans.some((b) => b.ipk === ident)) return true
    return !!(tree && tree.st && tree.st.banned.has(ident))
  }

  function emitRoomState () {
    emit('room-state', { ownerKey: ownerIdent, bans: bans ? { list: bans.list, sig: bans.sig } : null })
  }

  // The owner key is learned from the room (first claim wins) and then pinned.
  // Only the owner can sign bans/rotations with it, so a later conflicting
  // claim changes nothing.
  function learnOwner (claim, rec) {
    if (tree) return // invite-tree rooms: the owner is fixed by the signed genesis record
    if (typeof claim !== 'string' || !IDENT_RE.test(claim)) return
    if (!ownerIdent) {
      ownerIdent = claim
      emitRoomState()
      recomputeRoster()
      pushStatus()
      return
    }
    if (claim !== ownerIdent) security('owner-conflict', { peer: rec.noiseId.slice(0, 8), nick: rec.nick })
  }

  function rebuildBannedApps () {
    bannedApps.clear()
    for (const [appId, ident] of identOf) if (isBanned(ident)) bannedApps.add(appId)
  }

  function removeBannedConn (rec) {
    rec.rejected = true
    if (rec.appId) bannedApps.add(rec.appId)
    if (bans && bans.list.bans.some((b) => b.ipk === rec.ident)) sendConn(rec, { ch: 'sys', t: 'removed', list: bans.list, sig: bans.sig })
    // invite tree: the signed records that remove them, so their device can check it and leave
    else if (tree) sendRecords(rec)
    if (conns.get(rec.noiseId) === rec) conns.delete(rec.noiseId)
    pending.delete(rec.noiseId)
    setTimeout(() => { try { rec.socket.end() } catch {} ; try { rec.socket.destroy() } catch {} }, 300)
    if (rec.appId) {
      reports.delete(rec.appId)
      lost.delete(rec.appId)
      knownEntries.delete(rec.appId)
    }
    recomputeRoster()
  }

  function enforceBans () {
    rebuildBannedApps()
    for (const rec of [...conns.values(), ...pending.values(), ...side.values()]) {
      if (rec.ident && isBanned(rec.ident) && !rec.rejected) removeBannedConn(rec)
    }
    for (const id of bannedApps) {
      reports.delete(id)
      lost.delete(id)
    }
    recomputeRoster()
    pushStatus()
  }

  // Accept a ban list only when the pinned owner signed it for THIS room and it is newer.
  function acceptBans (list, sig) {
    if (!ownerIdent || list.owner !== ownerIdent || list.room !== roomId) return false
    if (!verifyBans(list, sig)) return false
    if (bans && list.seq <= bans.list.seq) return false
    bans = { list, sig }
    emit('bans', { list: list.bans, seq: list.seq })
    emitRoomState()
    if (isBanned(selfIdent) && !iAmOwner()) {
      selfRemoved()
    } else {
      enforceBans()
    }
    return true
  }

  function onBans (msg) {
    const ok = acceptBans(msg.list, msg.sig)
    if (!ok && !(bans && msg.list.seq <= bans.list.seq)) security('bad-bans', {})
    return ok
  }

  function selfRemoved () {
    if (turnedAway) return // already on our way out
    emit('removed', { name: roomName }) // the app shows the "Removed by owner" notice
    turnedAway = true // stay quiet while leaving
    Promise.resolve().then(() => leaveRoom({ silent: true })).catch(() => {})
  }

  // A member told us we were banned: believe it only if the owner's signature checks out.
  function onRemoved (msg) {
    if (!(joined || connecting) || iAmOwner()) return
    const { list, sig } = msg
    if (ownerIdent && list.owner !== ownerIdent) return
    if (!verifyBans(list, sig) || list.room !== roomId) return
    if (!list.bans.some((b) => b.ipk === selfIdent)) return
    if (!ownerIdent) ownerIdent = list.owner
    bans = { list, sig }
    selfRemoved()
  }

  function nextBanList (mutate) {
    const cur = bans ? bans.list.bans : []
    const nextBans = mutate([...cur])
    if (nextBans.length > MAX_BANS) return null
    const list = { v: 1, room: roomId, owner: selfIdent, seq: (bans ? bans.list.seq : 0) + 1, ts: now(), bans: nextBans }
    return { list, sig: signBans(identity, list) }
  }

  function publishBans (next) {
    bans = next
    emit('bans', { list: next.list.bans, seq: next.list.seq })
    emitRoomState()
    gossip({ ch: 'sys', t: 'bans', list: next.list, sig: next.sig })
    enforceBans()
  }

  // Owner: remove a device from the room and refuse it from now on, on every member.
  function banPeer (target) {
    if (!joined) return
    if (tree) {
      const ident = resolveIdent(target)
      if (ident && tree.st && tree.st.nodes.has(ident)) return treePrune({ target: ident, branch: false, spam: false })
    }
    if (!iAmOwner()) return toast('Only the room owner can ban someone from the room.', 'error')
    const needle = String(target || '')
    let ident = IDENT_RE.test(needle) ? needle : identOf.get(needle) || gossipIdent.get(needle) || null
    if (!ident) {
      const rec = [...conns.values()].find((r) => r.noiseId.startsWith(needle) && needle.length >= 8)
      ident = rec ? rec.ident : null
    }
    if (!ident) return toast("Can't identify that device yet. Try again when it is connected to you.", 'error')
    if (ident === selfIdent) return toast("You can't ban yourself.", 'error')
    if (isBanned(ident)) return toast('Already banned.')
    const rec = [...conns.values()].find((r) => r.ident === ident)
    const appId = rec ? rec.appId : ([...identOf, ...gossipIdent].find(([, v]) => v === ident)?.[0])
    const nickName = (rec && rec.nick) || (appId && knownEntries.get(appId) && knownEntries.get(appId).nick) || 'peer'
    const next = nextBanList((arr) => [...arr, { ipk: ident, nick: nickName, ts: now() }])
    if (!next) return toast('The ban list is full.', 'error')
    publishBans(next)
    toast(`${nickName} was banned from this room. Every member will refuse them.`)
  }

  function unbanPeer (ident) {
    if (!joined) return
    if (!iAmOwner()) return toast('Only the room owner can unban.', 'error')
    ident = String(ident || '')
    if (!isBanned(ident)) return
    const entry = bans.list.bans.find((b) => b.ipk === ident)
    const next = nextBanList((arr) => arr.filter((b) => b.ipk !== ident))
    publishBans(next)
    toast(`${entry ? entry.nick : 'The device'} is unbanned. They can join again with the room words.`)
  }

  // Owner: new room words, delivered over the authenticated connections to
  // everyone still connected (banned devices are not), who then move over.
  async function rotateRoom () {
    if (!joined) return
    if (tree) {
      if (!rekeyRoom('')) return toast('Only the owner or an admin can change the room key.', 'error')
      return toast('New room key sent to the members who stay.')
    }
    if (!iAmOwner()) return toast('Only the room owner can change the room words.', 'error')
    if (roomKind !== 'invite') return toast('Only rooms with invite words can change their words.', 'error')
    const fresh = generateInvite(roomMode === 'high' ? 'high' : 'standard')
    const res = resolveJoin({ invite: fresh.phrase }) // slow KDF, also gives the new room id
    if (!res.ok) return toast(res.error, 'error')
    const notice = { oldId: roomId, newId: res.id, invite: fresh.phrase, ts: now(), owner: selfIdent }
    const rsig = signRotate(identity, notice)
    let list2 = null
    if (bans) {
      const l = { v: 1, room: res.id, owner: selfIdent, seq: 1, ts: now(), bans: bans.list.bans }
      list2 = { list: l, sig: signBans(identity, l) }
    }
    // banned devices are not invited to the new words, even if they are still
    // connected (for example reached only through another member)
    const rotateMsg = { ch: 'sys', t: 'rotate', ...notice, rsig, ...(roomName ? { name: roomName } : {}), ...(roomMax ? { max: roomMax } : {}), ...(list2 ? { list: list2.list, sig: list2.sig } : {}) }
    rotateMsg.uid = rid()
    seenAdd(rotateMsg.uid)
    for (const rec of conns.values()) {
      if (rec.ident && isBanned(rec.ident)) continue
      sendConn(rec, rotateMsg)
    }
    toast('New room words sent to the members. Moving everyone over…')
    // let the notices leave the sockets, then move ourselves too
    setTimeout(() => emitMigration({ ...notice, name: roomName, max: roomMax, owner: true, ownerKey: selfIdent, bans: list2 }), 1500)
  }

  function onRotateNotice (msg) {
    if (!joined || iAmOwner()) return false
    if (!ownerIdent || msg.owner !== ownerIdent || msg.oldId !== roomId) return false
    if (!verifyRotate(msg, msg.rsig)) { security('bad-rotate', {}); return false }
    let list2 = null
    if (msg.list) {
      if (msg.list.owner !== msg.owner || msg.list.room !== msg.newId || !verifyBans(msg.list, msg.sig)) return false
      list2 = { list: msg.list, sig: msg.sig }
    }
    if (isBanned(selfIdent) || (list2 && list2.list.bans.some((b) => b.ipk === selfIdent))) {
      // we are banned: do not follow to the new words, and leave. Still let the
      // notice travel on to members behind us (the caller forwards it).
      selfRemoved()
      return true
    }
    // forward first (done by the caller), then move; the manager checks that the words
    // really lead to the announced new room id before it opens it
    setTimeout(() => emitMigration({ oldId: msg.oldId, newId: msg.newId, invite: msg.invite, name: msg.name || roomName, max: msg.max || roomMax, owner: false, ownerKey: msg.owner, bans: list2 }), 600)
    return true
  }

  function emitMigration (m) {
    if (!joined || roomId !== m.oldId) return
    emit('rotate', {
      ...m,
      nick,
      blocked: [...blockedKeys.entries()].map(([key, v]) => ({ key, nick: v.nick, reason: v.reason, ts: v.ts }))
    })
  }

  // Restore what this device remembers about the room (saved record): local
  // blocks, the pinned owner and the last owner-signed ban list.
  function applyPersisted (cmd, { quiet = false } = {}) {
    cmd = cmd || {}
    if (Array.isArray(cmd.blocked)) {
      for (const b of cmd.blocked.slice(0, 256)) {
        if (b && typeof b.key === 'string' && IDENT_RE.test(b.key)) {
          blockedKeys.set(b.key, { nick: cleanNick(b.nick), reason: String(b.reason || 'user').slice(0, 16), ts: Number(b.ts) || now() })
        }
      }
    }
    if (typeof cmd.ownerKey === 'string' && IDENT_RE.test(cmd.ownerKey)) {
      if (isOwner && cmd.ownerKey !== selfIdent) isOwner = false // this profile is not the creator's any more
      if (cmd.ownerKey === selfIdent) isOwner = true // the saved owner key is this device: we created the room
      if (cmd.ownerKey !== selfIdent || isOwner) ownerIdent = cmd.ownerKey
    }
    if (cmd.bans && cmd.bans.list && ownerIdent) {
      const list = cleanBanList(cmd.bans.list)
      const sig = cmd.bans.sig
      if (list && typeof sig === 'string' && list.owner === ownerIdent && list.room === roomId && verifyBans(list, sig) && (!bans || list.seq > bans.list.seq)) {
        bans = { list, sig }
        rebuildBannedApps()
        if (!quiet) enforceBans()
      }
    }
    if (joined && bans && isBanned(selfIdent) && !iAmOwner()) return selfRemoved()
    if (!quiet && (cmd.blocked || cmd.ownerKey || cmd.bans)) {
      emitBlocked()
      recomputeRoster()
      pushStatus()
    }
  }

  // ======================================================== invite-tree rooms
  function setupTree (t) {
    t = t || {}
    tree = {
      room: t.room,
      key: t.key,
      epoch: Number.isInteger(t.epoch) && t.epoch > 0 ? t.epoch : 1,
      prev: (Array.isArray(t.prev) ? t.prev : []).filter((p) => p && /^[0-9a-f]{64}$/.test(p.topic) && /^[0-9a-f]{64}$/.test(p.secret))
        .slice(0, MAX_PREV).map((p) => ({ epoch: Number(p.epoch) || 0, topic: b4a.from(p.topic, 'hex'), secret: b4a.from(p.secret, 'hex') })),
      records: new Map(),
      st: null,
      rekey: t.rekey || null,
      upgrade: t.upgrade || null
    }
    if (typeof t.owner === 'string' && IDENT_RE.test(t.owner)) ownerIdent = t.owner
    ingest(Array.isArray(t.records) ? t.records : [])
    if (!tree.st) recomputeTree()
    isOwner = !!ownerIdent && ownerIdent === selfIdent
    if (!roomName && tree.st && tree.st.name) roomName = tree.st.name
  }

  function treeSaveData () {
    return {
      room: tree.room,
      key: tree.key,
      epoch: tree.epoch,
      owner: ownerIdent,
      prev: tree.prev.map((p) => ({ epoch: p.epoch, topic: hex(p.topic), secret: hex(p.secret) })),
      records: [...tree.records.values()],
      rekey: tree.rekey,
      upgrade: tree.upgrade
    }
  }

  // the app saves the room (key, epoch, records) whenever it changes
  function scheduleSave () {
    if (!tree || saveTimer) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      if (tree && (joined || connecting)) emit('tree-save', { tree: treeSaveData() })
    }, 300)
  }

  function myRole () {
    if (!tree || !tree.st) return null
    if (selfIdent === tree.st.owner) return 'owner'
    const n = tree.st.nodes.get(selfIdent)
    return n ? n.role : 'unknown'
  }

  function joinExtra (topicBuf, kind, joinOpts) {
    const h = hex(topicBuf)
    if (extraTopics.has(h) || (topic && hex(topic) === h)) return
    try {
      extraTopics.set(h, { discovery: swarm.join(topicBuf, joinOpts), kind })
    } catch {}
  }

  async function leaveExtra (h) {
    const e = extraTopics.get(h)
    if (!e) return
    extraTopics.delete(h)
    try { await swarm.leave(b4a.from(h, 'hex')) } catch {}
    try { if (e.discovery) await e.discovery.destroy() } catch {}
  }

  function servedNotes () {
    if (!tree || !tree.st || !joined || now() < gateLockUntil) return []
    return activeNotes(tree.st, now()).slice(0, MAX_GATES)
  }

  // every key this device can prove: the room key first, then previous room
  // keys (catch-up) and the open invites it serves (gates)
  function keyRing () {
    const ring = [{ role: 'primary', secret: roomSecret }]
    if (tree) {
      for (const p of tree.prev) ring.push({ role: 'prev', epoch: p.epoch, secret: p.secret, g: 'p' + p.epoch })
      for (const n of servedNotes()) ring.push({ role: 'invite', note: n, secret: b4a.from(n.key, 'hex'), g: 'i' + n.id.slice(0, 8) })
    }
    return ring
  }

  function authMessage (socket) {
    const msg = { ch: 'auth', t: 'proof', proof: makeProof(roomSecret, socket.handshakeHash, socket.publicKey) }
    const alt = keyRing().slice(1).map((k) => ({ g: k.g, p: makeProof(k.secret, socket.handshakeHash, socket.publicKey) }))
    if (alt.length) msg.alt = alt
    return msg
  }

  // Which key did the other side prove, and which of ours matched?
  function classifyProof (rec, raw) {
    const hh = rec.socket.handshakeHash
    const rpk = rec.socket.remotePublicKey
    const theirs = [{ g: '', p: raw.proof }]
    if (Array.isArray(raw.alt)) {
      for (const x of raw.alt.slice(0, 40)) if (x && typeof x.g === 'string' && x.g.length <= 12 && typeof x.p === 'string') theirs.push(x)
    }
    const ring = keyRing()
    const ok = (k, x) => verifyProof(k.secret, hh, rpk, x.p)
    if (ok(ring[0], theirs[0])) return { kind: 'peer' }
    for (const k of ring) if (k.role === 'invite' && ok(k, theirs[0])) return { kind: 'joiner', note: k.note }
    for (const k of ring) if (k.role === 'prev' && ok(k, theirs[0])) return { kind: 'behind', epoch: k.epoch }
    for (const x of theirs.slice(1)) {
      if (x.g[0] === 'i' && lobby && ok(ring[0], x)) return { kind: 'gate' }
      if (x.g[0] === 'p' && ok(ring[0], x)) return { kind: 'ahead' }
    }
    // A joiner who is let in by one member is still connecting to the other members that serve
    // the same invite. By the time its proof arrives there, the join has already reached them,
    // the invite counts as used and is no longer in the ring. That is not an unknown device.
    if (tree && tree.st && rec.noiseId) {
      for (const n of recentlySpentNotes()) if (ok({ secret: b4a.from(n.key, 'hex') }, theirs[0])) return { kind: 'spent', note: n }
    }
    return null
  }

  // Invites whose words (their key) we still know and that were used, cancelled or expired
  // within the last SPENT_GRACE ms, newest first. Genuine strangers can't prove any of them.
  function recentlySpentNotes () {
    const t = now()
    const active = new Set(servedNotes().map((n) => n.id))
    return [...tree.st.notes.values()]
      .filter((n) => n.key && !active.has(n.id) && (n.used || n.uses.length ? t - n.usedTs < SPENT_GRACE : n.exp > t - SPENT_GRACE))
      .sort((a, b) => b.ts - a.ts)
      .slice(0, 30)
  }

  // wrong-guess limits while this device serves invites
  function onAuthFail (rec) {
    if (!tree || ![...extraTopics.values()].some((e) => e.kind === 'gate')) return
    const t = now()
    authFails = authFails.filter((x) => t - x < GATE_LOCK_WINDOW)
    authFails.push(t)
    const n = (failsByKey.get(rec.noiseId) || 0) + 1
    failsByKey.set(rec.noiseId, n)
    if (failsByKey.size > 1024) failsByKey.clear()
    if (n >= GATE_FAILS_PER_KEY) blockedNoise.set(rec.noiseId, null)
    if (authFails.length >= GATE_LOCK_FAILS && t >= gateLockUntil) {
      gateLockUntil = t + GATE_LOCK_TIME
      authFails = []
      emit('security', { kind: 'invite-guess-lock' }) // never throttled away
      updateGates()
    }
  }

  function closeSoon (rec, ms = 1500) {
    setTimeout(() => { try { rec.socket.end() } catch {} ; try { rec.socket.destroy() } catch {} }, ms)
  }

  function onSideWire (rec, msg) {
    if (msg.ch === 'sys' && msg.t === 'hello') {
      if (rec.ident) return
      if (!checkHello(rec, msg)) return
      rec.appId = msg.id
      rec.nick = msg.nick
      if (isBanned(rec.ident)) return removeBannedConn(rec)
      if (rec.cls === 'joiner') return gateOffer(rec)
      if (rec.cls === 'behind') return catchUp(rec)
      return
    }
    switch (msg.ch + '/' + msg.t) {
      case 'gate/offer': return rec.cls === 'gate' && onGateOffer(rec, msg)
      case 'gate/redeem': return rec.cls === 'joiner' && onRedeem(rec, msg)
      case 'gate/ticket': return rec.cls === 'gate' && onTicket(rec, msg)
      case 'gate/refused':
        if (rec.cls === 'gate' && lobby && lobby.rec === rec && !lobby.done) {
          lobby.refused = msg.reason
          if (lobby.wake) lobby.wake()
        }
        return
      case 'tree/recs':
        if (rec.cls === 'gate') {
          if (lobby && lobby.offer && lobby.rec === rec) {
            for (const r of msg.recs) if (r.b.room === lobby.offer.room && lobby.recs.size < MAX_RECORDS) lobby.recs.set(recordId(r.b), r)
          }
        } else if (tree) {
          ingest(msg.recs) // e.g. the records that removed this device
        }
        return
      case 'sys/rekey':
        if (rec.cls === 'ahead' && onRekey(msg)) closeSoon(rec, 500)
        return
      case 'sys/upgrade':
        if (rec.cls === 'ahead') onUpgradeNotice(msg)
        return
      case 'sys/removed':
        return onRemoved(msg)
    }
  }

  // gate: someone proved the words of an invite we serve
  function gateOffer (rec) {
    const note = rec.clsInfo.note
    if (!tree || !note) return closeSoon(rec, 0)
    sendConn(rec, { ch: 'gate', t: 'offer', room: tree.room, inv: note.id, owner: ownerIdent, inviter: note.by, ...(roomName ? { name: roomName } : {}), ...(roomMax ? { max: roomMax } : {}) })
  }

  // joiner: a gate offered the room behind our words
  function onGateOffer (rec, msg) {
    if (!lobby || lobby.done || (lobby.rec && lobby.rec !== rec)) return closeSoon(rec, 0)
    const tk = lobby.ticket
    if (tk && (msg.room !== tk.b.room || msg.inv !== recordId(tk.b) || msg.inviter !== tk.b.by)) {
      security('bad-gate', {})
      return closeSoon(rec, 0)
    }
    lobby.offer = msg
    lobby.rec = rec
    clearTimeout(rec.sideTimer)
    rec.sideTimer = setTimeout(() => cutOff(rec, 'side-timeout'), ADMIT_WAIT)
    const join = makeJoin(identity, msg.room, msg.inv, lobby.keys, { nick, p: [msg.inv] })
    sendConn(rec, { ch: 'gate', t: 'redeem', rec: join })
    if (lobby.wake) lobby.wake()
  }

  // gate: check the join record against the tree and hand over the room key
  function onRedeem (rec, msg) {
    const note = rec.clsInfo.note
    const fail = (reason) => { sendConn(rec, { ch: 'gate', t: 'refused', reason }); closeSoon(rec) }
    if (!tree || !tree.st || !note) return fail('This invite is not served here any more.')
    const j = msg.rec
    if (j.b.by !== rec.ident || j.b.inv !== note.id || j.b.room !== tree.room) return fail('That invite does not match.')
    if (Math.abs(j.b.ts - now()) > CLOCK_SKEW) return fail('Your device clock is more than 5 minutes off. Fix the time and try again.')
    if (isBanned(rec.ident)) return removeBannedConn(rec)
    if (tree.st.nodes.has(rec.ident)) {
      // already a member: let them back in. The invite stays unused and the tree does not change.
      toast(`${cleanNick(j.b.nick || rec.nick)} is already in this room, so that invite was not used.`)
      return sendTicket(rec, { again: true })
    }
    const c = acceptRecord(j, tree.room, now())
    if (!c) return fail('The invite signature does not check out.')
    const cur = tree.st.notes.get(note.id)
    if (!cur || cur.used || cur.cancelled || cur.exp <= now() || noteFull(cur)) return fail('This invite was already used, cancelled or has expired.')
    const trial = evaluateTree([...tree.records.values(), c], { room: tree.room, owner: ownerIdent, reader: identity })
    const node = trial.nodes.get(rec.ident)
    if (!node || node.parent !== note.by) return fail('This invite can no longer be used.')
    storeLocal(c)
    sendTicket(rec)
    toast(`${cleanNick(j.b.nick || rec.nick)} joined with an invite.`)
  }

  function sendTicket (rec, extra = {}) {
    sendRecords(rec, undefined, {
      onDone: () => {
        if (rec.closed) return
        sendConn(rec, { ch: 'gate', t: 'ticket', ...extra, room: tree.room, key: tree.key, epoch: tree.epoch, owner: ownerIdent, ...(roomName ? { name: roomName } : {}), ...(roomMax ? { max: roomMax } : {}) })
        closeSoon(rec, 3000)
      }
    })
  }

  // joiner: we're in; the manager opens the real room with these keys
  function onTicket (rec, msg) {
    if (!lobby || lobby.done || lobby.rec !== rec || !lobby.offer || msg.room !== lobby.offer.room || msg.owner !== lobby.offer.owner) return
    const records = [...lobby.recs.values()]
    const st = evaluateTree(records, { room: msg.room, owner: msg.owner })
    if (st.owner !== msg.owner || !st.nodes.has(selfIdent)) {
      lobby.refused = 'the invite tree from that member did not include this device'
      if (lobby.wake) lobby.wake()
      return
    }
    lobby.done = true
    if (msg.again) toast("You're already in this room, so that invite was not used. You stay where you were in the tree.")
    emit('admitted', {
      tree: { room: msg.room, key: msg.key, epoch: msg.epoch, owner: msg.owner, records, prev: [] },
      name: msg.name || roomName,
      max: msg.max || null,
      nick,
      blocked: [...blockedKeys.entries()].map(([key, v]) => ({ key, nick: v.nick, reason: v.reason, ts: v.ts }))
    })
    closeSoon(rec, 200)
    if (lobby.wake) lobby.wake()
  }

  // a member who missed key changes reached us on an old key: pass on the newest
  function catchUp (rec) {
    if (!tree) return
    if (rec.clsInfo.epoch === 0 && tree.upgrade) sendConn(rec, tree.upgrade)
    else if (tree.rekey) sendConn(rec, { ch: 'sys', t: 'rekey', ...tree.rekey })
    closeSoon(rec, 3000)
  }

  const SYNC_BURST = 4 // chunks sent immediately before pacing
  const SYNC_PACE_MS = 220 // ~45 tokens/sec for max-size chunks, safely below RATE_PER_SEC (60)
  const IDS_PER_MSG = 500

  function clearSync (rec) {
    if (rec.syncTimer) { clearTimeout(rec.syncTimer); rec.syncTimer = null }
    if (rec.syncQueue) rec.syncQueue = []
  }

  function sendPaced (rec, frames, onDone) {
    if (rec.closed) return
    if (!rec.syncQueue) rec.syncQueue = []
    for (const f of frames) rec.syncQueue.push(f)
    if (onDone) rec.syncQueue.push({ _done: onDone })
    if (rec.syncTimer) return
    let sentBurst = 0
    const drain = () => {
      rec.syncTimer = null
      if (rec.closed || (!joined && !connecting)) { clearSync(rec); return }
      while (rec.syncQueue.length) {
        const next = rec.syncQueue[0]
        if (next._done) { rec.syncQueue.shift(); next._done(); continue }
        if (sentBurst >= SYNC_BURST) {
          sentBurst = SYNC_BURST - 1 // pace 1 frame per SYNC_PACE_MS after initial burst
          rec.syncTimer = setTimeout(drain, SYNC_PACE_MS)
          return
        }
        rec.syncQueue.shift()
        sendConn(rec, next)
        sentBurst++
      }
    }
    drain()
  }

  function sendRecordIds (rec) {
    if (!tree) return
    const ids = [...tree.records.keys()]
    const frames = []
    for (let i = 0; i < ids.length; i += IDS_PER_MSG) {
      frames.push({ ch: 'tree', t: 'ids', ids: ids.slice(i, i + IDS_PER_MSG) })
    }
    if (frames.length) sendPaced(rec, frames)
  }

  function onTreeWire (rec, msg) {
    if (!tree) return
    if (msg.t === 'have') {
      if (msg.h !== recordsDigest(tree.records.keys())) {
        // New peers (d: 1) use delta sync; older builds fall back to paced full sync.
        if (msg.d === 1) sendRecordIds(rec)
        else sendRecords(rec)
      }
      return
    }
    if (msg.t === 'ids') {
      const missing = msg.ids.filter((id) => !tree.records.has(id))
      if (missing.length) {
        const frames = []
        for (let i = 0; i < missing.length; i += IDS_PER_MSG) {
          frames.push({ ch: 'tree', t: 'want', ids: missing.slice(i, i + IDS_PER_MSG) })
        }
        sendPaced(rec, frames)
      }
      return
    }
    if (msg.t === 'want') {
      const list = []
      for (const id of msg.ids) {
        const r = tree.records.get(id)
        if (r) list.push(r)
      }
      if (list.length) sendRecords(rec, list)
      return
    }
    if (msg.t === 'recs') {
      if (msg.uid) {
        if (seen.has(msg.uid)) return
        seenAdd(msg.uid)
      }
      const fresh = ingest(msg.recs)
      if (fresh.length) gossipRecords(fresh, rec)
    }
  }

  // Split records into wire messages: at most MAX_RECS_PER_MSG each, and small enough
  // to stay well under one line's byte limit (a report with many readers is ~20 KB).
  function chunks (list) {
    const out = []
    const budget = Math.floor(MAX_LINE_BYTES * 0.6)
    let cur = []
    let size = 0
    for (const r of list) {
      const n = b4a.byteLength(JSON.stringify(r))
      if (cur.length && (cur.length >= MAX_RECS_PER_MSG || size + n > budget)) { out.push(cur); cur = []; size = 0 }
      cur.push(r)
      size += n + 1
    }
    if (cur.length) out.push(cur)
    return out
  }

  function sendRecords (rec, list = [...tree.records.values()], { onDone } = {}) {
    if (!tree) return
    const frames = chunks(list).map((c) => ({ ch: 'tree', t: 'recs', recs: c }))
    sendPaced(rec, frames, onDone)
  }

  function gossipRecords (list, except = null) {
    for (const c of chunks(list)) gossip({ ch: 'tree', t: 'recs', recs: c }, except)
  }

  // add records from the wire; returns only the new ones that actually apply
  function ingest (list) {
    if (!tree || !Array.isArray(list) || !list.length) return []
    if (tree.records.size >= MAX_RECORDS) return []
    const t = now()
    const candidates = []
    const seenBatch = new Set()
    for (const r of list) {
      if (candidates.length >= MAX_RECORDS) break
      const c = acceptRecord(r, tree.room, t)
      if (!c) continue
      const id = recordId(c.b)
      const cur = tree.records.get(id)
      if (cur) { if (c.k && !cur.k) cur.k = c.k; continue }
      if (seenBatch.has(id)) continue
      seenBatch.add(id)
      candidates.push({ id, c })
    }
    if (!candidates.length) return []

    // Trial-evaluate against the current log so invalid, unauthorized or
    // throwaway-key records are never persisted, counted against MAX_RECORDS,
    // or gossiped onward.
    const merged = new Map(tree.records)
    for (const { id, c } of candidates) merged.set(id, c)
    const st = evaluateTree(merged.values(), { room: tree.room, owner: ownerIdent || null, reader: identity })
    const applied = new Set(st.log.map((e) => e.id))
    let legacyReports = 0
    for (const r of tree.records.values()) if (r.b.t === 'report' && !r.b.n) legacyReports++

    const fresh = []
    for (const { id, c } of candidates) {
      if (tree.records.size >= MAX_RECORDS) break
      let keep = applied.has(id)
      if (!keep && c.b.t === 'report' && !c.b.n && legacyReports < 32) {
        // 0.4.0 sealed report for other judges: bounded so it cannot fill the log
        keep = true
        legacyReports++
      } else if (!keep && (c.b.t === 'dismiss' || c.b.t === 'reopen')) {
        const ref = merged.get(c.b.report)
        const node = st.nodes.get(c.b.by)
        if (ref && ref.b.t === 'report' && !ref.b.n && node && !node.banned.size) keep = true
      }
      if (!keep) continue
      tree.records.set(id, c)
      fresh.push(c)
    }
    if (fresh.length) recomputeTree()
    return fresh
  }

  function recomputeTree () {
    if (!tree) return
    tree.st = evaluateTree(tree.records.values(), { room: tree.room, owner: ownerIdent || null, reader: identity })
    if (!ownerIdent && tree.st.owner) {
      ownerIdent = tree.st.owner
      isOwner = ownerIdent === selfIdent
    }
    if (!roomName && tree.st.name) roomName = tree.st.name
    scheduleSave()
    if (!joined) return
    if (isBanned(selfIdent) && !iAmOwner()) return selfRemoved()
    // don't wipe lastRosterJson: a tree record (an invite, a report) is not a
    // roster change. Clearing it made every member look new and toasted "is here".
    enforceBans()
    updateGates()
    emitTree()
    emitRoomState()
  }

  function emitTree () {
    if (!tree || !tree.st || !joined) return
    const view = treeView(tree.st, selfIdent, now())
    const nickOf = (ipk) => {
      if (ipk === selfIdent && nick) return nick
      for (const [appId, ident] of [...identOf, ...gossipIdent]) if (ident === ipk && knownEntries.get(appId)) return knownEntries.get(appId).nick
      const n = tree.st.nodes.get(ipk)
      return (n && n.nick) || ''
    }
    const online = new Set()
    for (const m of computeRoster()) {
      const ident = m.id === selfId ? selfIdent : identOf.get(m.id) || gossipIdent.get(m.id)
      if (ident) online.add(ident)
    }
    for (const n of view.nodes) { n.nick = nickOf(n.ipk); n.online = online.has(n.ipk) }
    if (view.invitedBy) view.invitedBy.nick = nickOf(view.invitedBy.ipk) || view.invitedBy.nick
    for (const k of Object.keys(view.names || {})) view.names[k] = nickOf(k) || view.names[k]
    emit('tree', { view })
  }

  // serve every open invite we know (as an announce-only "gate" topic)
  function updateGates () {
    if (!tree || !swarm) return
    const want = new Map(servedNotes().map((n) => [n.topic, n]))
    for (const [h, e] of [...extraTopics]) if (e.kind === 'gate' && !want.has(h)) leaveExtra(h).catch(() => {})
    for (const h of want.keys()) joinExtra(b4a.from(h, 'hex'), 'gate', { server: true, client: false })
  }

  // ---- hidden room key changes
  function rekeyRoom (why = '') {
    if (!tree || !joined || !tree.st) return false
    if (!mayRekey(tree.st, selfIdent, why)) return false
    const n = { v: 4, room: tree.room, epoch: tree.epoch + 1, key: newRoomKey(), by: selfIdent, ts: now(), why }
    const msg = { ch: 'sys', t: 'rekey', n, s: signRekey(identity, n) }
    if (why && tree.records.get(why)) msg.pr = tree.records.get(why)
    msg.uid = rid()
    seenAdd(msg.uid)
    for (const r of conns.values()) if (!(r.ident && isBanned(r.ident))) sendConn(r, msg)
    switchKey(msg)
    return true
  }

  function onRekey (msg) {
    if (!tree || !(joined || connecting)) return false
    const n = msg.n
    if (n.room !== tree.room) return false
    if (msg.pr) ingest([msg.pr])
    if (!tree) return false
    if (!verifyRekey(n, msg.s) || !mayRekey(tree.st, n.by, n.why)) { security('bad-rotate', {}); return false }
    if (isBanned(selfIdent) && !iAmOwner()) { selfRemoved(); return true }
    if (n.epoch < tree.epoch) return false
    // two key changes at once: everyone settles on the same one
    if (n.epoch === tree.epoch && (n.key === tree.key || !(keyHash(n.key) < keyHash(tree.key)))) return false
    switchKey(msg)
    return true
  }

  function switchKey (msg) {
    const n = msg.n
    const old = { epoch: tree.epoch, topic, secret: roomSecret }
    if (topic && discovery) extraTopics.set(hex(topic), { discovery, kind: 'prev' })
    tree.prev = [old, ...tree.prev.filter((p) => p.epoch !== old.epoch && p.epoch !== n.epoch)].slice(0, MAX_PREV)
    const keepPrev = new Set(tree.prev.map((p) => hex(p.topic)))
    for (const [h, e] of [...extraTopics]) if (e.kind === 'prev' && !keepPrev.has(h)) leaveExtra(h).catch(() => {})
    tree.key = n.key
    tree.epoch = n.epoch
    tree.rekey = { n, s: msg.s, ...(msg.pr ? { pr: msg.pr } : {}) }
    const k = roomKeys(n.key)
    roomSecret = k.secret
    topic = k.topic
    try {
      discovery = swarm.join(topic, { server: true, client: true })
    } catch {}
    extraTopics.delete(hex(topic))
    scheduleSave()
    pushStatus()
    emit('tree-rekey', { epoch: tree.epoch })
  }

  // ---- legacy words room -> invite-tree room (owner, one time)
  function upgradeRoom () {
    if (!joined) return
    if (roomKind !== 'invite' && roomKind !== 'short') return toast('This room already uses personal invites.', 'error')
    if (!iAmOwner()) return toast('Only the room owner can upgrade the room.', 'error')
    const g = makeGenesis(identity, { name: roomName, nick: nick || '' })
    const room = g.b.room
    const recs = [g]
    const done = new Set([selfIdent])
    for (const [appId, ident] of [...identOf, ...gossipIdent]) {
      if (done.has(ident) || isBanned(ident) || recs.length > MAX_MEMBERS) continue
      done.add(ident)
      const nk = knownEntries.get(appId) ? knownEntries.get(appId).nick : ''
      recs.push(makeRecord(identity, room, 'adopt', { target: ident, ...(nk ? { nick: nk } : {}), p: logHeads(recs, room) }))
    }
    const n = { oldId: roomId, room, key: newRoomKey(), owner: selfIdent, ts: now(), gid: recordId(g.b) }
    let list2 = null
    if (bans) {
      const l = { v: 1, room, owner: selfIdent, seq: 1, ts: now(), bans: bans.list.bans }
      list2 = { list: l, sig: signBans(identity, l) }
    }
    const msg = { ch: 'sys', t: 'upgrade', n, s: signUpgrade(identity, n), recs, ...(list2 ? { list: list2.list, sig: list2.sig } : {}), ...(roomName ? { name: roomName } : {}), ...(roomMax ? { max: roomMax } : {}) }
    msg.uid = rid()
    seenAdd(msg.uid)
    for (const r of conns.values()) if (!(r.ident && isBanned(r.ident))) sendConn(r, msg)
    toast('Upgrading the room to personal invites. Moving everyone over…')
    setTimeout(() => emitUpgrade(msg), 1500)
  }

  function onUpgradeNotice (msg) {
    if ((roomKind !== 'invite' && roomKind !== 'short') || !joined) return false
    const n = msg.n
    if (!ownerIdent || n.owner !== ownerIdent || n.oldId !== roomId) return false
    if (!verifyUpgrade(n, msg.s)) { security('bad-rotate', {}); return false }
    const g = msg.recs.find((r) => r.b.t === 'genesis')
    if (!g || g.b.by !== n.owner || g.b.room !== n.room || recordId(g.b) !== n.gid || !verifyRecord(g) || roomIdFor(n.owner, g.b.nonce) !== n.room) return false
    if (isBanned(selfIdent) || (msg.list && msg.list.bans.some((b) => b.ipk === selfIdent))) { selfRemoved(); return true }
    setTimeout(() => emitUpgrade(msg), 600)
    return true
  }

  function emitUpgrade (msg) {
    if (!joined || msg.n.oldId !== roomId) return
    const { uid, ...stored } = msg
    emit('upgrade', {
      oldId: roomId,
      tree: {
        room: msg.n.room,
        key: msg.n.key,
        epoch: 1,
        owner: msg.n.owner,
        records: msg.recs,
        // the old words stay known as "epoch 0" so members who were away can still catch up
        prev: [{ epoch: 0, topic: hex(topic), secret: hex(roomSecret) }],
        upgrade: stored
      },
      name: msg.name || roomName,
      max: msg.max || roomMax,
      nick,
      owner: iAmOwner(),
      bans: msg.list ? { list: msg.list, sig: msg.sig } : null,
      blocked: [...blockedKeys.entries()].map(([key, v]) => ({ key, nick: v.nick, reason: v.reason, ts: v.ts }))
    })
  }

  // ---- local moderation actions
  function resolveIdent (target) {
    const t = String(target || '')
    if (IDENT_RE.test(t)) return t
    return identOf.get(t) || gossipIdent.get(t) || ''
  }

  // Sign a record, check it would actually apply, then store and share it.
  function treeAdd (t, fields, okText, prebuilt = null) {
    if (!joined) return null
    if (!tree || !tree.st) { toast('This needs a room with personal invites. The owner can upgrade the room first.', 'error'); return null }
    if (fields && 'target' in fields && !fields.target) { toast("Can't identify that member yet.", 'error'); return null }
    const heads = logHeads(tree.records.values(), tree.room)
    const rec = prebuilt || makeRecord(identity, tree.room, t, { ...(fields || {}), ...(heads.length ? { p: heads } : {}) })
    const c = acceptRecord(rec, tree.room)
    const id = c ? recordId(c.b) : null
    const trial = c ? evaluateTree([...tree.records.values(), c], { room: tree.room, owner: ownerIdent, reader: identity }) : null
    if (!c || !trial.log.some((e) => e.id === id)) { toast("You're not allowed to do that here.", 'error'); return null }
    storeLocal(c)
    if (okText) toast(okText)
    return id
  }

  function storeLocal (c) {
    tree.records.set(recordId(c.b), c)
    recomputeTree()
    gossipRecords([c])
  }

  function treePrune (cmd) {
    if (!tree || !tree.st) return toast('Pruning needs a room with personal invites.', 'error')
    const target = resolveIdent(cmd.target)
    const keep = (Array.isArray(cmd.keep) ? cmd.keep : []).map(resolveIdent).filter(Boolean).slice(0, 64)
    const before = new Set(tree.st.banned)
    const branch = cmd.branch === true
    const spam = cmd.spam === true
    // a spam removal also confirms the removed people who have an open report (that this device can read)
    const confirm = spam && target ? pruneCandidates(tree.st, selfIdent, target, branch, keep).filter((x) => x !== target && openReportCount(tree.st, x) > 0) : []
    const id = treeAdd('prune', { target, branch, spam, keep, ...(spam ? { confirm } : {}), ...(cmd.note ? { note: String(cmd.note).slice(0, 120) } : {}) })
    if (!id) return
    const removed = [...tree.st.banned].filter((x) => !before.has(x))
    if (spam) confirmReportsAbout(removed)
    toast(removed.length === 1 ? 'Removed 1 member from the room.' : `Removed ${removed.length} members from the room.`)
    // the people who stay move to a new hidden key; the removed ones never get it
    if (removed.length) rekeyRoom(id)
  }

  // Removing someone for spam also says "spam" on the reports about them that this
  // device may rule on, so the reporters get their points back.
  function confirmReportsAbout (removed) {
    const set = new Set(removed)
    for (const r of [...tree.st.reports.values()]) {
      if (r.legacy || !set.has(r.target) || r.final || (r.status === 'confirmed' && !isStaff(tree.st, selfIdent))) continue
      const a = reportActions(tree.st, selfIdent, r)
      if (a.rule) treeAdd('verdict', { report: r.id, vd: 'confirm', l: a.l, s: a.s }, null)
    }
  }

  function treeVerdict (cmd) {
    if (!tree || !tree.st) return
    const r = tree.st.reports.get(String(cmd.report || ''))
    const a = reportActions(tree.st, selfIdent, r)
    if (!a.rule) return toast("You can't decide this report.", 'error')
    const vd = cmd.vd === 'confirm' ? 'confirm' : 'dismiss'
    const id = treeAdd('verdict', { report: r.id, vd, l: a.l, s: a.s }, vd === 'confirm' ? 'Marked as spam.' : 'Marked as not spam.')
    // "Spam" can also remove the member, when this device may remove them
    if (id && vd === 'confirm' && cmd.remove && r.target && tree.st.nodes.has(r.target) && !tree.st.banned.has(r.target)) {
      treePrune({ target: r.target, branch: false, spam: true, keep: [] })
    }
    return id
  }

  function treeVote (cmd) {
    if (!tree || !tree.st) return
    const r = tree.st.reports.get(String(cmd.report || ''))
    const a = reportActions(tree.st, selfIdent, r)
    if (!a.vote) return toast("You can't vote on this report.", 'error')
    return treeAdd('vote', { report: r.id, l: a.l, s: a.s }, 'Vote counted.')
  }

  function treeReport (cmd) {
    const target = resolveIdent(cmd.target)
    if (target === selfIdent) return toast("You can't report yourself.", 'error')
    if (!tree || !tree.st) return toast('Reports need a room with personal invites.', 'error')
    if (!target || !tree.st.nodes.has(target)) return toast("Can't identify that member yet.", 'error')
    if (tree.st.nodes.get(selfIdent) && !treeCanReport(tree.st, selfIdent)) return toast("You don't have enough points to report right now.", 'error')
    // sealed: only the owner, the admins, the reported person's inviters and a few peers who may vote can read it
    const rec = makeReport(identity, tree.st, { target, uid: cmd.uid ? String(cmd.uid).slice(0, 40) : '', text: cmd.text ? String(cmd.text).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200) : '', reason: String(cmd.reason || 'spam').slice(0, 120), p: logHeads(tree.records.values(), tree.room) })
    if (!rec) return toast('Nobody can judge this report right now.', 'error')
    // this is the only place the confirmation shows: nothing about a report is announced to the room
    treeAdd('report', null, `Reported as spam. ${tree.st.rules.stake} points staked.`, rec)
  }

  function cleanPolicy (cmd) {
    const n = (v, d, max) => { const x = Math.floor(Number(v)); return Number.isFinite(x) ? Math.max(0, Math.min(max, x)) : d }
    const p = tree && tree.st ? tree.st.policy : {}
    return {
      quota: n(cmd.quota, p.quota, 1000),
      spamRevoke: n(cmd.spamRevoke, p.spamRevoke, 100),
      spamRemove: n(cmd.spamRemove, p.spamRemove, 100),
      falseReports: n(cmd.falseReports, p.falseReports, 100)
    }
  }

  function createInvite (cmd) {
    if (!joined) return
    if (!tree || !tree.st) return toast('Personal invites need a room with personal invites. The owner can upgrade this room first.', 'error')
    if (!treeCanInvite(tree.st, selfIdent)) return toast("You can't create invites in this room right now.", 'error')
    const mode = cmd.mode === 'high' ? 'high' : 'standard'
    // a group link (many people, a use limit, up to 30 days) is for the owner and admins only
    let group = null
    if (cmd.group != null) {
      const me = tree.st.nodes.get(selfIdent)
      if (!me || (me.role !== 'owner' && me.role !== 'admin')) return toast('Only the owner and admins can make group links.', 'error')
      group = Math.max(0, Math.min(GROUP_MAX_USES, Math.floor(Number(cmd.group)) || 0))
    }
    const lim = group !== null ? GROUP_TTL : INVITE_TTL[mode]
    const ttl = Number(cmd.ttl) > 0 ? Math.min(Number(cmd.ttl), lim.max) : lim.def
    const inv = generateInvite(mode)
    const keys = deriveInviteKeys(inv.phrase) // slow KDF
    // optional name of a group link ("Family"), part of the signed record
    const label = group !== null ? cleanGroupLabel(cmd.label) : ''
    const note = makeInviteNote(identity, tree.room, keys, { mode, ttl, group, label, p: logHeads(tree.records.values(), tree.room) })
    const c = acceptRecord(note, tree.room)
    const id = recordId(c.b)
    const trial = evaluateTree([...tree.records.values(), c], { room: tree.room, owner: ownerIdent, reader: identity })
    if (!trial.log.some((e) => e.id === id)) return toast(group !== null ? "You can't make group links in this room right now." : 'You have no invites left in this room.', 'error')
    storeLocal(c)
    emit('invite-created', { id, phrase: inv.phrase, words: inv.words, mode, exp: note.b.exp, ...(group !== null ? { group: true, limit: group, ...(label ? { label } : {}) } : {}), link: inviteLink(inv.phrase, { b: note.b, s: note.s }) })
    return { id, phrase: inv.phrase }
  }

  // ---------------------------------------------------------- roster gossip
  // Our own signed "member id <-> device identity" statement, so members who are
  // not directly connected to us (e.g. behind a VPN) still learn who we are.
  function ownPresence () {
    if (!roomId) return {}
    return { ipk: selfIdent, isig: signPresence(identity, roomId, selfId) }
  }

  // Learn a member's device identity from its signed self-report in the roster.
  // A direct connection's hello is authoritative and is never overridden.
  function learnPresence (m, reporterId) {
    if (!m || m.id !== reporterId || !m.ipk || !m.isig || !roomId) return
    const direct = findConnByAppId(m.id)
    if (direct && direct.ident) return
    if (gossipIdent.get(m.id) === m.ipk) return
    if (!verifyPresence(m.ipk, m.isig, roomId, m.id)) return
    gossipIdent.set(m.id, m.ipk)
    recomputeRoster() // the roster signature includes identities, so the change is published
  }

  function ownReportMembers () {
    const members = [{ id: selfId, nick, inCall: myCall.inCall, kind: myCall.kind, ...ownPresence() }]
    for (const rec of conns.values()) {
      if (!rec.appId) continue
      const known = knownEntries.get(rec.appId)
      members.push({
        id: rec.appId,
        nick: known ? known.nick : rec.nick || 'peer',
        inCall: known ? !!known.inCall : false,
        kind: known ? known.kind || null : null
      })
    }
    return members
  }

  function publishRoster () {
    if (!joined) return
    const report = { members: ownReportMembers(), ts: now() }
    reports.set(selfId, report)
    gossip({ ch: 'sys', t: 'roster', from: selfId, members: report.members, ts: report.ts })
  }

  function onRosterTick () {
    // a connection that went silent (network gone, no close event yet) is dead
    const t = now()
    for (const rec of [...conns.values()]) {
      if (t - rec.lastSeen > LIVENESS_TIMEOUT) { try { rec.socket.destroy() } catch {} }
    }
    for (const [id, l] of lost) {
      if (t - l.ts > LOST_TTL) lost.delete(id)
    }
    publishRoster()
    const cutoff = now() - TOMBSTONE_TTL
    for (const [id, ts] of tombstones) {
      if (ts < cutoff) tombstones.delete(id)
    }
    recomputeRoster()
  }

  function onRosterReport (msg) {
    if (typeof msg.from !== 'string' || msg.from === selfId || !Array.isArray(msg.members)) return
    const ts = typeof msg.ts === 'number' ? msg.ts : now()
    if (shunned(msg.from)) return
    if (msg.members.some((m) => m.id === selfId)) admitted = true
    const prev = reports.get(msg.from)
    if (!prev && reports.size >= MAX_REPORTS) return
    // learn the reporter's signed identity even from a report we otherwise skip
    for (const m of msg.members) if (m && m.id === msg.from) learnPresence(m, msg.from)
    if (prev && prev.ts >= ts) return
    reports.set(msg.from, { members: msg.members.slice(0, 64), ts })

    // a fresh self-report clears any tombstone (peer rejoined)
    if (tombstones.has(msg.from) && ts > tombstones.get(msg.from)) {
      tombstones.delete(msg.from)
    }
    // cache self-described entries (nick / call state are self-authoritative)
    for (const m of msg.members) {
      if (m && m.id === msg.from) {
        learnPresence(m, msg.from)
        knownEntries.set(m.id, {
          id: m.id,
          nick: String(m.nick || 'peer').slice(0, 32),
          inCall: !!m.inCall,
          kind: m.kind || null
        })
      }
    }
    recomputeRoster()
  }

  function onLeaving (msg) {
    if (!msg.from || msg.from === selfId) return
    reports.delete(msg.from)
    lost.delete(msg.from)
    tombstones.set(msg.from, typeof msg.ts === 'number' ? msg.ts : now())
    publishRoster()
    recomputeRoster()
  }

  // Merge fresh reports into one roster. Self-reports win for nick/call state.
  function computeRoster () {
    const cutoff = now() - ROSTER_TTL
    const best = new Map() // id -> { id, nick, inCall, kind, self, _reporter, _ts }
    const consider = (m, reporterId, ts) => {
      if (!m || typeof m.id !== 'string' || shunned(m.id)) return
      const tomb = tombstones.get(m.id)
      if (tomb && !(reporterId === m.id && ts > tomb)) return
      const entry = {
        id: m.id,
        nick: String(m.nick || 'peer').slice(0, 32),
        inCall: !!m.inCall,
        kind: m.kind || null,
        self: m.id === selfId,
        _reporter: reporterId,
        _ts: ts
      }
      const cur = best.get(m.id)
      if (!cur) return void best.set(m.id, entry)
      const curSelfReported = cur._reporter === m.id
      const newSelfReported = reporterId === m.id
      if (newSelfReported !== curSelfReported) {
        if (newSelfReported) best.set(m.id, entry)
        return
      }
      if (ts >= cur._ts) best.set(m.id, entry)
    }

    for (const [reporterId, report] of reports) {
      if (report.ts < cutoff) continue
      for (const m of report.members) consider(m, reporterId, report.ts)
    }

    return [...best.values()]
      .map(({ _reporter, _ts, ...m }) => ({ ...m, online: true }))
      .sort((a, b) => a.nick.localeCompare(b.nick) || a.id.localeCompare(b.id))
  }

  // Everyone we know about: the online members plus recently dropped ones
  // (marked online: false). Only the online ones count toward limits, chess
  // opponents and calls.
  function computeRosterAll () {
    const live = computeRoster()
    const ids = new Set(live.map((m) => m.id))
    const t = now()
    for (const [id, l] of lost) {
      if (ids.has(id) || t - l.ts > LOST_TTL || shunned(id) || tombstones.has(id)) continue
      const known = knownEntries.get(id)
      live.push({ id, nick: known ? known.nick : 'peer', inCall: false, kind: null, self: false, online: false })
    }
    return live.sort((a, b) => a.nick.localeCompare(b.nick) || a.id.localeCompare(b.id))
  }

  // what the UI uses to refer to a device: its identity, else the connection key
  function keyFor (appId) {
    const rec = findConnByAppId(appId)
    return rec ? rec.ident || rec.noiseId : null
  }

  function peerView (m) {
    const ident = m.id === selfId ? selfIdent : (identOf.get(m.id) || gossipIdent.get(m.id) || null)
    const node = tree && tree.st && ident ? tree.st.nodes.get(ident) : null
    return { ...m, key: m.online ? keyFor(m.id) : null, ident, isOwner: !!ident && ident === ownerIdent, ...(tree ? { role: node ? node.role : null, inTree: !!node } : {}) }
  }

  // ---- local block list: by public key (direct peers) and app id (gossiped peers)
  function blockPeer (idOrKey) {
    const needle = String(idOrKey || '')
    if (!needle || needle === selfId || needle === selfIdent) return toast("You can't block yourself.", 'error')
    let rec = findConnByAppId(needle)
    if (!rec) rec = [...conns.values()].find((r) => r.ident === needle)
    if (!rec) rec = conns.get(needle) || [...conns.values()].find((r) => r.noiseId.startsWith(needle) && needle.length >= 8)
    let appId = rec ? rec.appId : identOf.has(needle) ? needle : null
    if (!appId && IDENT_RE.test(needle)) appId = [...identOf, ...gossipIdent].find(([, v]) => v === needle)?.[0] || null
    const ident = (rec && rec.ident) || (appId && (identOf.get(appId) || gossipIdent.get(appId))) || (IDENT_RE.test(needle) ? needle : null)
    if (appId) {
      blockedApps.add(appId)
      lost.delete(appId)
      reports.delete(appId)
    }
    const nickName = (appId && knownEntries.get(appId) && knownEntries.get(appId).nick) || (rec && rec.nick) || 'peer'
    if (rec) {
      blockKey(rec.noiseId, nickName, 'user', ident)
      try { rec.socket.destroy() } catch {}
      conns.delete(rec.noiseId)
    } else if (ident) {
      blockKey(needle, nickName, 'user', ident)
    }
    if (appId) knownEntries.delete(appId)
    recomputeRoster()
    pushStatus()
    toast(`${nickName} is blocked on this device. This does not affect other members.`)
  }

  function unblockPeer (key) {
    const entry = blockedKeys.get(String(key))
    if (!entry) return
    blockedKeys.delete(String(key))
    for (const [noiseId, ident] of [...blockedNoise]) if (ident === String(key) || noiseId === String(key)) blockedNoise.delete(noiseId)
    for (const [appId, ident] of identOf) if (ident === String(key)) blockedApps.delete(appId)
    emitBlocked()
    toast(`${entry.nick} is unblocked on this device. They can reconnect.`)
  }

  function rosterHas (id) {
    return computeRoster().some((m) => m.id === id)
  }

  function recomputeRoster () {
    if (!joined) return
    const all = computeRosterAll()
    const roster = all.filter((m) => m.online)

    const rosterJson = JSON.stringify(all.map(peerView))
    if (rosterJson !== lastRosterJson) {
      const prevList = lastRosterJson ? JSON.parse(lastRosterJson) : []
      const before = new Set(prevList.map((m) => m.id))
      const wasOnline = new Map(prevList.map((m) => [m.id, m.online !== false]))
      lastRosterJson = rosterJson
      emit('peers', { peers: JSON.parse(rosterJson) })
      pushStatus()

      for (const id of before) {
        if (!all.some((m) => m.id === id)) onPeerGone(id)
      }
      pushChess() // opponent online/offline may have changed
    }

    const participants = roster.filter((m) => m.inCall).map((m) => ({ id: m.id, nick: m.nick, kind: m.kind }))
    const callJson = JSON.stringify(participants)
    if (callJson !== lastCallJson) {
      lastCallJson = callJson
      emit('call', { participants })
    }
  }

  function onPeerGone (id) {
    if (chessInvite && chessInvite.from === id) chessInvite = null
    if (chessPending && chessPending.to === id) chessPending = null
    pushChess()
    knownEntries.delete(id)

    if (game && isGameRunning()) {
      if (game.isHost) {
        if (game.phase === 'question') maybeReveal() // fewer pending answers now
      } else if (game.host === id) {
        abortLocalGame('The host left the room')
      }
    }
  }

  // ------------------------------------------------------------------ chat
  function sendChat (text) {
    text = String(text || '').slice(0, MAX_CHAT).trim()
    if (!text || !joined) return
    const msg = { ch: 'chat', t: 'msg', from: selfId, nick, text, ts: now() }
    gossip(msg)
    emit('chat', { id: msg.uid, from: selfId, nick, text, ts: msg.ts, self: true })
  }

  function onChatMessage (msg) {
    if (typeof msg.text !== 'string') return
    emit('chat', {
      id: msg.uid || rid(),
      from: msg.from,
      nick: String(msg.nick || 'peer').slice(0, 32),
      text: msg.text.slice(0, MAX_CHAT),
      ts: msg.ts || now(),
      self: msg.from === selfId
    })
  }

  // ------------------------------------------------------------------ call
  function callJoin (kind) {
    if (!joined) return toast('Join a room first.', 'error')
    myCall.inCall = true
    myCall.kind = kind === 'audio' ? 'audio' : 'video'
    publishRoster()
    recomputeRoster()
  }

  function callLeave () {
    if (!myCall.inCall) return
    myCall.inCall = false
    myCall.kind = null
    publishRoster()
    recomputeRoster()
  }

  // ------------------------------------------------------------------ game
  //
  // "Blitz Quiz": 5 multiple-choice questions, everyone answers at once,
  // 100 pts for a correct answer + up to 50 speed bonus. The peer who
  // starts the game is the authoritative Host: it validates every answer
  // and is the only one broadcasting state (sanitized — the correct option
  // is never sent before the reveal phase).

  const QUESTIONS = [
    { q: 'What is the capital of Japan?', options: ['Tokyo', 'Osaka', 'Kyoto', 'Seoul'], correct: 0 },
    { q: 'How many legs does a spider have?', options: ['6', '8', '10', '12'], correct: 1 },
    { q: 'Which planet is known as the Red Planet?', options: ['Venus', 'Jupiter', 'Mars', 'Saturn'], correct: 2 },
    { q: 'What is 7 × 8?', options: ['54', '56', '63', '48'], correct: 1 },
    { q: 'Which language do web browsers run natively?', options: ['Python', 'Java', 'JavaScript', 'C++'], correct: 2 },
    { q: 'What is the largest ocean on Earth?', options: ['Atlantic', 'Indian', 'Arctic', 'Pacific'], correct: 3 },
    { q: 'How many players of one team are on a football (soccer) pitch?', options: ['9', '10', '11', '12'], correct: 2 },
    { q: 'What does “HTTP” stand for?', options: ['HyperText Transfer Protocol', 'High Throughput Transfer Process', 'HyperText Translation Protocol', 'Host Text Transfer Program'], correct: 0 },
    { q: 'Which gas do plants absorb for photosynthesis?', options: ['Oxygen', 'Carbon dioxide', 'Nitrogen', 'Hydrogen'], correct: 1 },
    { q: 'What is the smallest prime number?', options: ['0', '1', '2', '3'], correct: 2 }
  ]

  function isGameRunning () {
    return game && (game.phase === 'waiting' || game.phase === 'question' || game.phase === 'reveal')
  }

  function seededRng (seedHex) {
    let h = 2166136261 >>> 0
    for (const c of seedHex) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0
    return () => {
      h = (Math.imul(h, 1664525) + 1013904223) >>> 0
      return h / 4294967296
    }
  }

  function startGame () {
    if (!joined) return toast('Join a room first.', 'error')
    if (isGameRunning()) return toast('A game is already running.', 'error')

    const players = computeRoster().slice(0, MAX_PLAYERS).map((m) => ({ id: m.id, nick: m.nick }))
    if (players.length < 2) return toast('Need at least 2 players — wait for someone to join.', 'error')

    const seed = rid()
    const rng = seededRng(seed)
    const order = QUESTIONS.map((_, i) => i)
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1))
      ;[order[i], order[j]] = [order[j], order[i]]
    }

    const scores = {}
    for (const p of players) scores[p.id] = 0

    game = {
      id: rid(),
      host: selfId,
      isHost: true,
      players,
      scores,
      order: order.slice(0, Q_TOTAL),
      qIndex: 0,
      phase: 'question',
      answers: {},
      endsAt: 0
    }

    gossip({ ch: 'game', t: 'start', gameId: game.id, from: selfId, host: selfId, players, ts: now() })
    hostAskQuestion()
  }

  function hostQuestion () {
    return QUESTIONS[game.order[game.qIndex]]
  }

  function hostState (extra = {}) {
    return {
      id: game.id,
      host: game.host,
      players: game.players,
      phase: game.phase,
      qIndex: game.qIndex,
      qTotal: game.order.length,
      scores: game.scores,
      ...extra
    }
  }

  function hostBroadcast (state) {
    gossip({ ch: 'game', t: 'state', gameId: game.id, from: selfId, state })
    emit('game', { state })
  }

  function hostAskQuestion () {
    clearHostTimer()
    const q = hostQuestion()
    game.phase = 'question'
    game.answers = {}
    game.endsAt = now() + Q_TIME

    // sanitized: NO correct index here
    hostBroadcast(
      hostState({
        question: q.q,
        options: q.options,
        answered: [],
        endsAt: game.endsAt
      })
    )

    hostTimer = setTimeout(hostReveal, Q_TIME)
  }

  function hostAnswer (from, action) {
    if (!game || !game.isHost || game.phase !== 'question') return
    if (!game.players.some((p) => p.id === from)) return
    if (game.answers[from]) return
    const index = Number.isInteger(action.index) ? action.index : -1
    if (index < 0 || index > 3) return

    const q = hostQuestion()
    const correct = index === q.correct
    const remaining = Math.max(0, game.endsAt - now())
    const points = correct ? 100 + Math.round((50 * remaining) / Q_TIME) : 0

    game.answers[from] = { index, correct, points }
    game.scores[from] += points

    // update the "who has answered" list for everyone (still no correct index)
    hostBroadcast(
      hostState({
        question: q.q,
        options: q.options,
        answered: Object.keys(game.answers),
        endsAt: game.endsAt
      })
    )

    maybeReveal()
  }

  function maybeReveal () {
    if (!game || !game.isHost || game.phase !== 'question') return
    const roster = computeRoster()
    const onlinePlayers = game.players.filter((p) => roster.some((m) => m.id === p.id))
    const pending = onlinePlayers.filter((p) => !game.answers[p.id])
    if (pending.length === 0) hostReveal()
  }

  function hostReveal () {
    if (!game || !game.isHost || game.phase !== 'question') return
    clearHostTimer()
    const q = hostQuestion()
    game.phase = 'reveal'

    hostBroadcast(
      hostState({
        question: q.q,
        options: q.options,
        correct: q.correct,
        results: game.answers,
        endsAt: now() + REVEAL_TIME
      })
    )

    hostTimer = setTimeout(hostNext, REVEAL_TIME)
  }

  function hostNext () {
    if (!game || !game.isHost) return
    clearHostTimer()
    game.qIndex++
    if (game.qIndex >= game.order.length) return hostFinal()
    hostAskQuestion()
  }

  function hostFinal () {
    clearHostTimer()
    game.phase = 'final'
    const top = Math.max(...game.players.map((p) => game.scores[p.id]))
    const winners = game.players.filter((p) => game.scores[p.id] === top).map((p) => p.id)
    hostBroadcast(hostState({ winners }))
  }

  function hostSkip () {
    if (!game || !game.isHost) return
    if (game.phase === 'question') hostReveal()
    else if (game.phase === 'reveal') hostNext()
  }

  function endGame (reason) {
    if (!game) return
    if (game.isHost) {
      gossip({ ch: 'game', t: 'end', gameId: game.id, from: selfId, reason: reason || 'ended by host' })
      finishGame(reason || 'ended by host')
    } else {
      // ask the host politely; if the host is gone, abort locally
      if (rosterHas(game.host)) sendTo(game.host, { ch: 'game', t: 'action', gameId: game.id, from: selfId, to: game.host, action: { kind: 'end' } })
      else abortLocalGame('The host left the room')
    }
  }

  function finishGame (reason) {
    clearHostTimer()
    abortLocalGame(reason)
  }

  function abortLocalGame (reason) {
    if (!game || game.phase === 'aborted') return
    game.phase = 'aborted'
    emit('game', {
      state: {
        id: game.id,
        host: game.host,
        players: game.players,
        phase: 'aborted',
        reason,
        scores: game.scores || {}
      }
    })
  }

  function gameAction (action) {
    if (!game || !isGameRunning()) return
    if (game.isHost) return hostAction(selfId, action)
    sendTo(game.host, { ch: 'game', t: 'action', gameId: game.id, from: selfId, to: game.host, action })
  }

  function hostAction (from, action) {
    if (!game || !game.isHost || !action) return
    switch (action.kind) {
      case 'answer':
        return hostAnswer(from, action)
      case 'next':
        if (from === selfId) return hostSkip()
        break
      case 'end':
        if (from === selfId) return endGame('ended by host')
        break
    }
  }

  function onGameWire (msg) {
    switch (msg.t) {
      case 'start': {
        if (msg.from && msg.from !== msg.host) return
        if (isGameRunning() && game.id !== msg.gameId) return // ignore overlapping starts
        game = {
          id: msg.gameId,
          host: msg.host,
          isHost: msg.host === selfId,
          players: Array.isArray(msg.players) ? msg.players.slice(0, MAX_PLAYERS) : [],
          scores: {},
          phase: 'waiting'
        }
        if (game.isHost) return // host handles its own start locally
        emit('game', {
          state: { id: game.id, host: game.host, players: game.players, phase: 'waiting', scores: {} }
        })
        break
      }
      case 'state': {
        if (!game || game.isHost || !msg.state || msg.gameId !== game.id) return
        if (msg.from && msg.from !== game.host) return
        game.phase = msg.state.phase
        game.scores = msg.state.scores || {}
        game.lastState = msg.state
        emit('game', { state: msg.state })
        break
      }
      case 'action': {
        if (game && game.isHost && msg.gameId === game.id) hostAction(msg.from, msg.action || {})
        break
      }
      case 'end': {
        if (!game || msg.gameId !== game.id) return
        if (msg.from === game.host) finishGame(msg.reason || 'ended by host')
        break
      }
    }
  }

  function clearHostTimer () {
    if (hostTimer) {
      clearTimeout(hostTimer)
      hostTimer = null
    }
  }

  // ----------------------------------------------------------------- chess
  //
  // Two-player chess with no host. Every message is targeted at the
  // opponent over the 'game' envelope with g: 'chess':
  //   invite / accept / decline   set up a game (colors fixed in the invite)
  //   move                        { ply, move: { from, to, promotion? }, fen, san }
  //   reject                      receiver refused our move (illegal, out of
  //                               turn, wrong ply, or FEN mismatch -> desync)
  //   resign
  // Both sides run chess.js and accept only moves that are legal for the
  // sender's color, in order, and that produce the same FEN.

  function nickFor (id) {
    const k = knownEntries.get(id)
    return k ? k.nick : 'peer'
  }

  function chessView () {
    let session = null
    if (chess) {
      const opponent = chess.opponentOf(selfId)
      session = {
        ...chess.view(),
        opponent,
        opponentNick: nickFor(opponent),
        opponentOnline: joined && rosterHas(opponent),
        whiteNick: chess.white === selfId ? nick : nickFor(chess.white),
        blackNick: chess.black === selfId ? nick : nickFor(chess.black)
      }
    }
    return { session, invite: chessInvite, pending: chessPending }
  }

  function pushChess () {
    emit('chess', chessView())
  }

  function chessSend (to, payload) {
    sendTo(to, { ch: 'game', g: 'chess', from: selfId, to, ...payload })
  }

  function chessChallenge (to, color) {
    if (!joined) return toast('Join a room first.', 'error')
    if (!to) {
      const others = computeRoster().filter((m) => m.id !== selfId)
      if (others.length === 0) return toast('Wait for someone to join the room.', 'error')
      if (others.length > 1) return toast('Pick who to play.', 'error')
      to = others[0].id
    }
    if (to === selfId) return toast("You can't play yourself.", 'error')
    if (!rosterHas(to)) return toast('That player is not in the room.', 'error')
    if (chess && chess.status === 'active' && !chess.desync && rosterHas(chess.opponentOf(selfId))) {
      return toast('Finish or resign the current game first.', 'error')
    }
    const iAmWhite = color === 'w' ? true : color === 'b' ? false : (crypto.randomBytes(1)[0] & 1) === 0
    const gameId = rid()
    chessPending = {
      gameId,
      to,
      nick: nickFor(to),
      white: iAmWhite ? selfId : to,
      black: iAmWhite ? to : selfId
    }
    chessSend(to, { t: 'invite', gameId, white: chessPending.white, black: chessPending.black, nick })
    pushChess()
  }

  function chessNewGame () {
    if (!chess) return chessChallenge(null)
    // rematch against the same opponent with colors swapped
    return chessChallenge(chess.opponentOf(selfId), chess.myColor === 'w' ? 'b' : 'w')
  }

  function startChessSession ({ gameId, white, black }) {
    chess = new ChessSession({ gameId, white, black, selfId })
    chessInvite = null
    chessPending = null
    pushChess()
  }

  function chessAccept () {
    if (!chessInvite) return toast('No chess challenge to accept.', 'error')
    const inv = chessInvite
    if (!rosterHas(inv.from)) {
      chessInvite = null
      pushChess()
      return toast('That player left.', 'error')
    }
    chessSend(inv.from, { t: 'accept', gameId: inv.gameId })
    startChessSession(inv)
    toast(`Chess vs ${inv.nick}: you are ${chess.myColor === 'w' ? 'white' : 'black'}.`)
  }

  function chessDecline () {
    if (!chessInvite) return
    chessSend(chessInvite.from, { t: 'decline', gameId: chessInvite.gameId })
    chessInvite = null
    pushChess()
  }

  function chessMove (move) {
    if (!chess) return toast('No chess game running.', 'error')
    if (chess.status === 'active' && !rosterHas(chess.opponentOf(selfId))) {
      // a move the opponent never receives would put the two boards out of sync
      pushChess()
      return toast(`${nickFor(chess.opponentOf(selfId))} is disconnected. Wait for them to reconnect before moving.`, 'error')
    }
    const r = chess.localMove({ from: String(move.from || ''), to: String(move.to || ''), promotion: move.promotion })
    if (!r.ok) {
      pushChess()
      return toast('Move refused: ' + r.error, 'error')
    }
    chessSend(chess.opponentOf(selfId), { t: 'move', gameId: chess.gameId, ...r.payload })
    pushChess()
  }

  function chessResign () {
    if (!chess) return
    const r = chess.resign(selfId)
    if (!r.ok) return toast(r.error, 'error')
    chessSend(chess.opponentOf(selfId), { t: 'resign', gameId: chess.gameId })
    pushChess()
  }

  function onChessWire (rec, msg) {
    if (typeof msg.from !== 'string' || msg.from === selfId) return
    // if we have a direct connection to the claimed sender, it must come over it
    const direct = findConnByAppId(msg.from)
    if (direct && direct !== rec) return
    const from = msg.from

    switch (msg.t) {
      case 'invite': {
        const players = [msg.white, msg.black]
        if (!msg.gameId || msg.white === msg.black || !players.includes(from) || !players.includes(selfId)) return
        const current = chess && chess.status === 'active' && !chess.desync ? chess.opponentOf(selfId) : null
        if (current && current !== from && rosterHas(current)) {
          return chessSend(from, { t: 'decline', gameId: msg.gameId, reason: 'busy' })
        }
        const theirNick = String(msg.nick || nickFor(from)).slice(0, 32)
        chessInvite = { gameId: String(msg.gameId), from, nick: theirNick, white: msg.white, black: msg.black }
        toast(`${theirNick} challenges you to chess.`)
        return pushChess()
      }
      case 'accept': {
        if (!chessPending || chessPending.gameId !== msg.gameId || chessPending.to !== from) return
        const p = chessPending
        startChessSession(p)
        return toast(`${p.nick} accepted: you are ${chess.myColor === 'w' ? 'white' : 'black'}.`)
      }
      case 'decline': {
        if (!chessPending || chessPending.gameId !== msg.gameId || chessPending.to !== from) return
        toast(`${chessPending.nick} declined${msg.reason === 'busy' ? ' (already in a game)' : ''}.`)
        chessPending = null
        return pushChess()
      }
      case 'move': {
        if (!chess || chess.gameId !== msg.gameId) return
        const r = chess.remoteMove(from, msg)
        if (r.ignore) return
        if (!r.ok) {
          chessSend(from, { t: 'reject', gameId: chess.gameId, ply: msg.ply, reason: r.error })
          toast((r.desync ? 'Boards out of sync: ' : 'Rejected opponent move: ') + r.error, 'error')
        }
        return pushChess()
      }
      case 'reject': {
        if (!chess || chess.gameId !== msg.gameId || chess.opponentOf(selfId) !== from) return
        chess.peerRejected(String(msg.reason || 'unknown'), msg.ply)
        toast('Opponent rejected your move (' + (msg.reason || 'unknown') + '). Start a new game.', 'error')
        return pushChess()
      }
      case 'resign': {
        if (!chess || chess.gameId !== msg.gameId) return
        if (chess.resign(from).ok) toast(`${nickFor(from)} resigned.`)
        return pushChess()
      }
    }
  }

  // --------------------------------------------------------- GUI commands
  function pushStatus () {
    emit('status', {
      joined,
      connecting,
      id: roomId,
      name: roomName,
      max: roomMax,
      owner: isOwner,
      kind: roomKind,
      mode: roomMode,
      selfId,
      nick,
      peerCount: joined ? Math.max(0, computeRoster().length - 1) : 0,
      offlineCount: joined ? computeRosterAll().filter((m) => !m.online).length : 0,
      ownerKey: ownerIdent,
      iAmOwner: iAmOwner(),
      bannedCount: bans ? bans.list.bans.length : 0,
      ...(tree ? { epoch: tree.epoch, treeRole: myRole() } : {})
    })
  }

  function pushFullState () {
    pushStatus()
    pushChess()
    if (!joined) return
    emit('peers', { peers: computeRosterAll().map(peerView) })
    emit('blocked', { list: [...blockedKeys.entries()].map(([key, v]) => ({ key, nick: v.nick, reason: v.reason, ts: v.ts })) })
    emit('bans', { list: bans ? bans.list.bans : [], seq: bans ? bans.list.seq : 0 })
    emitRoomState()
    if (joined) emit('room-meta', { name: roomName, max: roomMax })
    if (tree) emitTree()
    const participants = computeRoster()
      .filter((m) => m.inCall)
      .map((m) => ({ id: m.id, nick: m.nick, kind: m.kind }))
    emit('call', { participants })
    if (game) {
      if (game.isHost) {
        // rebuild the current sanitized view for a reloaded GUI
        if (game.phase === 'question') {
          const q = hostQuestion()
          emit('game', {
            state: hostState({ question: q.q, options: q.options, answered: Object.keys(game.answers), endsAt: game.endsAt })
          })
        } else if (game.phase === 'reveal') {
          const q = hostQuestion()
          emit('game', {
            state: hostState({ question: q.q, options: q.options, correct: q.correct, results: game.answers, endsAt: 0 })
          })
        } else if (game.phase === 'final') {
          const top = Math.max(...game.players.map((p) => game.scores[p.id]))
          const winners = game.players.filter((p) => game.scores[p.id] === top).map((p) => p.id)
          emit('game', { state: hostState({ winners }) })
        } else {
          emit('game', { state: hostState({}) })
        }
      } else {
        emit('game', {
          state: game.lastState || { id: game.id, host: game.host, players: game.players, phase: game.phase, scores: game.scores || {} }
        })
      }
    } else {
      emit('game', { state: null })
    }
  }

  function onCommand (cmd) {
    if (!cmd || typeof cmd !== 'object') return
    switch (cmd.cmd) {
      case 'join':
        return joinRoom(cmd)
      case 'leave':
        return leaveRoom()
      case 'chat':
        return sendChat(cmd.text)
      case 'call-join':
        return callJoin(cmd.kind)
      case 'call-leave':
        return callLeave()
      case 'signal':
        if (joined && cmd.to && cmd.data) {
          sendTo(String(cmd.to), { ch: 'call', t: 'signal', from: selfId, to: String(cmd.to), data: cmd.data })
        }
        return
      case 'game-start':
        return startGame()
      case 'game-action':
        return gameAction(cmd.action || {})
      case 'game-end':
        if (game && game.isHost) return endGame('ended by host')
        return toast('Only the host can end the game.', 'error')
      case 'state':
        return pushFullState()
      case 'peer-block':
        return blockPeer(cmd.id)
      case 'peer-ban':
        return banPeer(cmd.id)
      case 'peer-unban':
        return unbanPeer(cmd.key)
      case 'rotate-words':
        return rotateRoom()
      case 'restore':
        return applyPersisted(cmd)
      case 'peer-unblock':
        return unblockPeer(cmd.key)
      case 'invite-show':
        if (joined) emit('room-opened', openedInfo())
        return
      case 'invite-create':
        return createInvite(cmd)
      case '_inject-record': { // tests only: what a modified client could do, gossip a record the rules would refuse
        if (!opts.testHooks || !tree) return
        const c = acceptRecord(cmd.rec, tree.room)
        if (c) storeLocal(c)
        return
      }
      case 'invite-cancel':
        return treeAdd('cancel', { inv: String(cmd.id || '') }, 'Invite cancelled.')
      case 'tree-prune':
        return treePrune(cmd)
      case 'tree-unprune':
        return treeAdd('unprune', { prune: String(cmd.prune || '') }, 'Prune undone. They can come back in.')
      case 'tree-role':
        return treeAdd('role', { target: resolveIdent(cmd.target), role: cmd.role === 'admin' ? 'admin' : 'member' }, cmd.role === 'admin' ? 'Admin role given.' : 'Admin role removed.')
      case 'tree-rights':
        return treeAdd('rights', { target: resolveIdent(cmd.target), invite: cmd.invite !== false, ...(cmd.quota != null ? { quota: Math.max(0, Math.min(1000, Math.floor(Number(cmd.quota)) || 0)) } : {}) }, cmd.invite === false ? 'Invite rights removed.' : 'Invite rights updated.')
      case 'tree-report':
        return treeReport(cmd)
      case 'tree-dismiss':
        return treeAdd('dismiss', { report: String(cmd.report || '') }, 'Marked as not spam.')
      case 'tree-reopen':
        return treeAdd('reopen', { report: String(cmd.report || '') }, 'Report reopened.')
      case 'tree-verdict':
        return treeVerdict(cmd)
      case 'tree-appeal':
        return treeAdd('appeal', { report: String(cmd.report || '') }, 'Appealed. The report goes up one level.')
      case 'tree-vote':
        return treeVote(cmd)
      case 'tree-override':
        return treeAdd('override', { target: resolveIdent(cmd.target), what: ['invite', 'remove', 'report'].includes(cmd.what) ? cmd.what : 'remove' }, 'Automatic action undone.')
      case 'tree-invites-give': {
        const n = Math.max(1, Math.min(100, Math.floor(Number(cmd.n)) || 0))
        return treeAdd('invgive', { target: resolveIdent(cmd.target), n }, `Gave ${n} more invite${n === 1 ? '' : 's'}.`)
      }
      case 'tree-invites-reset':
        return treeAdd('invreset', { target: resolveIdent(cmd.target) }, 'Invites reset.')
      case 'tree-rules': {
        // the owner's report settings: clamped to the allowed ranges, or all back to the defaults
        if (!tree || !tree.st) return
        const cur = cleanRules({ ...tree.st.rules, quota: tree.st.policy.quota })
        const f = cmd.reset === true ? cleanRules({ ...DEFAULT_RULES, quota: DEFAULT_POLICY.quota }) : cleanRules(cmd, tree.st.rules, tree.st.policy.quota)
        if (JSON.stringify(f) === JSON.stringify(cur)) return toast('Nothing changed.')
        return treeAdd('rules', f, cmd.reset === true ? 'Report settings set back to the defaults.' : 'Report settings saved.')
      }
      case 'tree-policy':
        return treeAdd('policy', cleanPolicy(cmd), 'Room settings saved.')
      case 'tree-state':
        return emitTree()
      case 'rekey':
        return rotateRoom()
      case 'upgrade-room':
        return upgradeRoom()
      case 'chess-invite':
        return chessChallenge(cmd.to ? String(cmd.to) : null, cmd.color)
      case 'chess-accept':
        return chessAccept()
      case 'chess-decline':
        return chessDecline()
      case 'chess-move':
        return chessMove(cmd.move || {})
      case 'chess-resign':
        return chessResign()
      case 'chess-new':
        return chessNewGame()
    }
  }


  async function destroy () {
    try { await leaveRoom({ silent: true }) } catch {}
    if (swarm) {
      const s = swarm
      swarm = null
      await s.destroy()
    }
  }

  return {
    selfId,
    command: onCommand,
    destroy,
    get joined () { return joined },
    get id () { return roomId },
    get blocked () { return [...blockedKeys.keys()] },
    get identity () { return selfIdent },
    get ownerKey () { return ownerIdent },
    get bans () { return bans ? bans.list.bans.map((b) => b.ipk) : [] },
    get tree () { return tree ? { room: tree.room, epoch: tree.epoch, key: tree.key, st: tree.st, records: tree.records.size } : null },
    get kind () { return roomKind },
    get connections () { return conns.size },
    get swarm () { return swarm },
    get chess () { return chess },
    // test hook: send a raw (possibly bogus) targeted wire envelope
    _sendRaw: (to, msg) => sendTo(to, { from: selfId, to, ...msg })
  }
}
