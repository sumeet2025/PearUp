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
import { roomTopic } from './topic.mjs'
import { ChessSession } from './chess-session.mjs'


// ------------------------------------------------------------- constants
const ROSTER_INTERVAL = 5000 // heartbeat period for roster gossip
const ROSTER_TTL = 15000 // a roster report is fresh for this long
const TOMBSTONE_TTL = 60000
const MAX_PLAYERS = 4
const Q_TOTAL = 5 // questions per match
const Q_TIME = 20000 // ms per question
const REVEAL_TIME = 6000 // ms on the reveal screen
const MAX_CHAT = 2000 // characters


export function createRoom (opts = {}) {
  const emit = opts.emit || (() => {})
  const swarmOptions = opts.swarmOptions || {}
  const FLUSH_TIMEOUT = opts.flushTimeout ?? 8000

  // ---------------------------------------------------------------- state
  let swarm = null
  let discovery = null
  let joined = false
  let connecting = false
  let roomCode = null
  let nick = null
  let topic = null

  const selfId = b4a.toString(crypto.randomBytes(8), 'hex')

  const conns = new Map() // noiseId -> { socket, noiseId, appId, nick }
  const seen = new Set() // gossip dedup
  const reports = new Map() // reporterId -> { members: [member], ts }
  const tombstones = new Map() // peerId -> ts (explicit "leaving" notices)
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
    swarm = new Hyperswarm(swarmOptions)
    swarm.on('connection', onConnection)
    swarm.on('error', () => {})
    return swarm
  }

  async function joinRoom (cmd) {
    const room = String(cmd.room || '').trim().slice(0, 64)
    const name = String(cmd.nick || '').trim().slice(0, 32)
    if (!room) return toast('Enter a room code first.', 'error')
    if (!name) return toast('Enter a nickname first.', 'error')
    if (joined) await leaveRoom({ silent: true })

    ensureSwarm()
    roomCode = room
    nick = name
    connecting = true
    pushStatus()

    try {
      topic = roomTopic(room)
      discovery = swarm.join(topic, { server: true, client: true })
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

    connecting = false
    joined = true

    reports.set(selfId, { members: ownReportMembers(), ts: now() })
    rosterTimer = setInterval(onRosterTick, ROSTER_INTERVAL)
    recomputeRoster()

    pushStatus()
    toast(`Joined room "${room}" — share the code with friends.`)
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

    try {
      if (topic) await swarm.leave(topic)
    } catch {}
    try {
      if (discovery) await discovery.destroy()
    } catch {}

    for (const rec of conns.values()) {
      try { rec.socket.destroy() } catch {}
    }

    conns.clear()
    reports.clear()
    tombstones.clear()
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

  function onConnection (socket, peerInfo) {
    const noiseId = b4a.toString(peerInfo.publicKey, 'hex')
    const rec = { socket, noiseId, appId: null, nick: null }
    conns.set(noiseId, rec)

    let buf = ''
    socket.on('data', (chunk) => {
      buf += chunk.toString()
      let i
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        if (!line.trim()) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        try {
          onWire(rec, msg)
        } catch (err) {
          toast('Protocol error: ' + (err && err.message || err), 'error')
        }
      }
    })

    const drop = () => {
      if (!conns.has(noiseId)) return
      conns.delete(noiseId)
      if (joined) {
        // our next heartbeat drops this peer; gossip immediately for snappy UX
        publishRoster()
        recomputeRoster()
      }
    }
    socket.on('close', drop)
    socket.on('error', () => {})

    // Identify ourselves on the fresh connection.
    sendConn(rec, { ch: 'sys', t: 'hello', id: selfId, nick })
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

  // Broadcast to every connection (except `except`), with dedup uid.
  function gossip (msg, except = null) {
    if (!msg.uid) msg.uid = rid()
    seenAdd(msg.uid)
    for (const rec of conns.values()) {
      if (rec !== except) sendConn(rec, msg)
    }
  }

  // Target one peer; direct connection when possible, flood as fallback.
  function sendTo (appId, msg, except = null) {
    if (!msg.uid) msg.uid = rid()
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

  function onWire (rec, msg) {
    if (!msg || typeof msg !== 'object' || !msg.ch) return

    // hello is connection-scoped, never deduped or forwarded
    if (msg.ch === 'sys' && msg.t === 'hello') {
      rec.appId = typeof msg.id === 'string' ? msg.id : null
      rec.nick = typeof msg.nick === 'string' ? msg.nick.slice(0, 32) : 'peer'
      if (rec.appId) {
        // remember the newest self-report we have for this peer
        const known = knownEntries.get(rec.appId)
        knownEntries.set(rec.appId, {
          id: rec.appId,
          nick: rec.nick,
          inCall: known ? !!known.inCall : false,
          kind: known ? known.kind : null
        })
        publishRoster() // let the newcomer learn the roster fast
        recomputeRoster()
      }
      return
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

  // ---------------------------------------------------------- roster gossip
  function ownReportMembers () {
    const members = [{ id: selfId, nick, inCall: myCall.inCall, kind: myCall.kind }]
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
    const prev = reports.get(msg.from)
    if (prev && prev.ts >= ts) return
    reports.set(msg.from, { members: msg.members.slice(0, 64), ts })

    // a fresh self-report clears any tombstone (peer rejoined)
    if (tombstones.has(msg.from) && ts > tombstones.get(msg.from)) {
      tombstones.delete(msg.from)
    }
    // cache self-described entries (nick / call state are self-authoritative)
    for (const m of msg.members) {
      if (m && m.id === msg.from) {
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
    tombstones.set(msg.from, typeof msg.ts === 'number' ? msg.ts : now())
    publishRoster()
    recomputeRoster()
  }

  // Merge fresh reports into one roster. Self-reports win for nick/call state.
  function computeRoster () {
    const cutoff = now() - ROSTER_TTL
    const best = new Map() // id -> { id, nick, inCall, kind, self, _reporter, _ts }
    const consider = (m, reporterId, ts) => {
      if (!m || typeof m.id !== 'string') return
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
      .map(({ _reporter, _ts, ...m }) => m)
      .sort((a, b) => a.nick.localeCompare(b.nick) || a.id.localeCompare(b.id))
  }

  function rosterHas (id) {
    return computeRoster().some((m) => m.id === id)
  }

  function recomputeRoster () {
    if (!joined) return
    const roster = computeRoster()

    const rosterJson = JSON.stringify(roster)
    if (rosterJson !== lastRosterJson) {
      const before = lastRosterJson ? new Set(JSON.parse(lastRosterJson).map((m) => m.id)) : new Set()
      lastRosterJson = rosterJson
      emit('peers', { peers: roster })
      pushStatus()

      for (const m of roster) {
        if (!before.has(m.id) && m.id !== selfId) toast(`${m.nick} is here`)
      }
      for (const id of before) {
        if (!roster.some((m) => m.id === id)) onPeerGone(id)
      }
    }

    const participants = roster.filter((m) => m.inCall).map((m) => ({ id: m.id, nick: m.nick, kind: m.kind }))
    const callJson = JSON.stringify(participants)
    if (callJson !== lastCallJson) {
      lastCallJson = callJson
      emit('call', { participants })
    }
  }

  function onPeerGone (id) {
    const known = knownEntries.get(id)
    toast(`${known ? known.nick : 'A peer'} left`)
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

    gossip({ ch: 'game', t: 'start', gameId: game.id, host: selfId, players, ts: now() })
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
    gossip({ ch: 'game', t: 'state', gameId: game.id, state })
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
      room: roomCode,
      selfId,
      nick,
      peerCount: joined ? Math.max(0, computeRoster().length - 1) : 0
    })
  }

  function pushFullState () {
    pushStatus()
    pushChess()
    if (!joined) return
    emit('peers', { peers: computeRoster() })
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
    get swarm () { return swarm },
    get chess () { return chess },
    // test hook: send a raw (possibly bogus) targeted wire envelope
    _sendRaw: (to, msg) => sendTo(to, { from: selfId, to, ...msg })
  }
}
