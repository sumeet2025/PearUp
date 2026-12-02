/*
 * PearTalk — renderer application.
 *
 * Talks to the P2P worker through the window.app bridge (see preload.js).
 * Owns: join flow, chat UI, WebRTC mesh calls (signaling rides the worker's
 * P2P connections), and the Blitz Quiz game board.
 */
'use strict'

/* ------------------------------------------------------------------ state */
const S = {
  selfId: null,
  nick: null,
  room: null,
  joined: false,
  peers: [], // [{ id, nick, inCall, kind, self }]
  chat: [],
  unreadChat: 0,
  tab: 'chat',
  call: {
    inCall: false,
    kind: null,
    participants: [], // [{ id, nick, kind }]
    muted: false,
    camOff: false,
    localStream: null,
    pcs: new Map() // peerId -> { pc, pendingIce: [], remoteStream }
  },
  game: null, // last game state from the worker (or null)
  myAnswerQ: -1, // qIndex we already answered
  myPick: -1, // option index we picked for that question
  lastGameId: null,
  chess: { session: null, invite: null, pending: null }, // from the worker
  chessSel: null, // selected square
  chessPromo: 'q',
  gameTab: 'chess'
}

const ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }
]

/* ---------------------------------------------------------------- helpers */
const $ = (id) => document.getElementById(id)

function toast (text, level = 'info') {
  const el = document.createElement('div')
  el.className = 'toast' + (level === 'error' ? ' toast-error' : '')
  el.textContent = text
  $('toasts').appendChild(el)
  setTimeout(() => el.remove(), 4200)
}

function initials (name) {
  return (name || '?').trim().slice(0, 2).toUpperCase()
}

function fmtTime (ts) {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

/* ------------------------------------------------------------------- tabs */
function switchTab (tab) {
  S.tab = tab
  $('tab-chat').classList.toggle('tab-active', tab === 'chat')
  $('tab-game').classList.toggle('tab-active', tab === 'game')
  $('chat-panel').classList.toggle('hidden', tab !== 'chat')
  $('game-panel').classList.toggle('hidden', tab !== 'game')
  if (tab === 'chat') {
    S.unreadChat = 0
    renderTabBadges()
    scrollChat()
  }
}

function renderTabBadges () {
  const chatBtn = $('tab-chat')
  chatBtn.textContent = S.unreadChat > 0 ? `💬 Chat (${S.unreadChat})` : '💬 Chat'
  const cs = S.chess.session
  const gameRunning = (S.game && ['waiting', 'question', 'reveal'].includes(S.game.phase)) ||
    !!S.chess.invite || !!(cs && cs.status === 'active')
  $('game-dot').classList.toggle('hidden', !gameRunning)
}

/* -------------------------------------------------------------- join flow */
function randomRoomCode () {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
  let out = ''
  const bytes = new Uint8Array(6)
  crypto.getRandomValues(bytes)
  for (const b of bytes) out += alphabet[b % alphabet.length]
  return 'pear-' + out
}

function doJoin () {
  const nick = $('nick-input').value.trim()
  const room = $('room-input').value.trim()
  if (!nick) return toast('Pick a nickname first.', 'error')
  if (!room) return toast('Enter (or generate) a room code.', 'error')
  S.nick = nick
  S.room = room
  $('join-status').textContent = 'Connecting to the swarm…'
  window.app.send({ cmd: 'join', room, nick })
}

function showMain () {
  $('join-screen').classList.add('hidden')
  $('main-screen').classList.remove('hidden')
  $('room-chip').textContent = '🔑 ' + S.room
  $('me-nick').textContent = '@' + S.nick
}

function showJoin () {
  $('main-screen').classList.add('hidden')
  $('join-screen').classList.remove('hidden')
  $('join-status').textContent = ''
}

/* --------------------------------------------------------- worker events */
window.app.onEvent((msg) => {
  switch (msg.ev) {
    case 'worker-ready':
      S.selfId = msg.selfId
      window.app.send({ cmd: 'state' })
      break
    case 'status':
      onStatus(msg)
      break
    case 'peers':
      S.peers = msg.peers || []
      renderPeers()
      renderChess()
      break
    case 'chat':
      onChat(msg)
      break
    case 'call':
      S.call.participants = msg.participants || []
      onCallParticipants()
      break
    case 'signal':
      onSignal(msg.from, msg.data).catch((err) => toast('Call error: ' + err.message, 'error'))
      break
    case 'game':
      onGameState(msg.state)
      break
    case 'chess':
      onChessState(msg)
      break
    case 'toast':
      toast(msg.text, msg.level)
      break
    case 'updating':
      toast('Downloading an update in the background…')
      break
    case 'updated':
      toast('Update installed — it will run on next start.')
      break
    case 'worker-error':
      toast('P2P worker error: ' + msg.message, 'error')
      break
    case 'worker-closed':
      toast('P2P worker stopped. Restart the app to reconnect.', 'error')
      break
  }
})

function onStatus (msg) {
  S.joined = !!msg.joined
  if (msg.selfId) S.selfId = msg.selfId
  const dot = $('conn-dot')
  if (msg.joined) {
    if ($('main-screen').classList.contains('hidden')) showMain()
    dot.className = 'status-dot on'
    $('conn-text').textContent = `online · ${msg.peerCount} peer${msg.peerCount === 1 ? '' : 's'}`
  } else if (msg.connecting) {
    dot.className = 'status-dot busy'
    $('conn-text').textContent = 'connecting…'
    $('join-status').textContent = 'Connecting to the swarm…'
  } else {
    dot.className = 'status-dot'
    $('conn-text').textContent = 'offline'
    if (!$('join-screen').classList.contains('hidden')) $('join-status').textContent = ''
    resetLocalState()
    showJoin()
  }
}

function resetLocalState () {
  hangUp({ silent: true })
  S.peers = []
  S.chat = []
  S.game = null
  S.lastGameId = null
  S.myAnswerQ = -1
  S.unreadChat = 0
  S.chess = { session: null, invite: null, pending: null }
  S.chessSel = null
  renderChess()
  $('chat-log').innerHTML = ''
  renderGame()
}

/* ------------------------------------------------------------------ peers */
function renderPeers () {
  const ul = $('participants')
  ul.innerHTML = ''
  const callIds = new Set(S.call.participants.map((p) => p.id))
  for (const p of S.peers) {
    const li = document.createElement('li')
    li.className = 'peer-row'

    const av = document.createElement('div')
    av.className = 'peer-avatar'
    av.textContent = initials(p.nick)
    li.appendChild(av)

    const name = document.createElement('span')
    name.className = 'truncate'
    name.textContent = p.nick
    li.appendChild(name)

    const badges = document.createElement('span')
    badges.className = 'flex gap-1 ml-auto shrink-0'
    if (p.self) {
      const b = document.createElement('span')
      b.className = 'badge'
      b.textContent = 'you'
      badges.appendChild(b)
    }
    if (S.game && S.game.host === p.id && ['waiting', 'question', 'reveal', 'final'].includes(S.game.phase)) {
      const b = document.createElement('span')
      b.className = 'badge badge-host'
      b.textContent = '👑 host'
      badges.appendChild(b)
    }
    if (callIds.has(p.id)) {
      const b = document.createElement('span')
      b.className = 'badge badge-call'
      b.textContent = (S.call.participants.find((x) => x.id === p.id) || {}).kind === 'audio' ? '🎙️' : '📹'
      badges.appendChild(b)
    }
    li.appendChild(badges)
    ul.appendChild(li)
  }
}

/* ------------------------------------------------------------------- chat */
function onChat (msg) {
  S.chat.push(msg)
  const nearBottom = isChatNearBottom()
  appendChat(msg)
  if (nearBottom || msg.self) scrollChat()
  if (S.tab !== 'chat' && !msg.self) {
    S.unreadChat++
    renderTabBadges()
  }
}

function isChatNearBottom () {
  const log = $('chat-log')
  return log.scrollHeight - log.scrollTop - log.clientHeight < 80
}

function scrollChat () {
  const log = $('chat-log')
  log.scrollTop = log.scrollHeight
}

function appendChat (msg) {
  const log = $('chat-log')
  const div = document.createElement('div')
  div.className = 'chat-msg ' + (msg.self ? 'chat-self' : 'chat-other')
  const meta = document.createElement('div')
  meta.className = 'meta'
  meta.textContent = `${msg.self ? 'You' : msg.nick} · ${fmtTime(msg.ts)}`
  const body = document.createElement('div')
  body.textContent = msg.text
  div.appendChild(meta)
  div.appendChild(body)
  log.appendChild(div)
}

function sysLine (text) {
  const log = $('chat-log')
  const div = document.createElement('div')
  div.className = 'chat-msg chat-sys'
  div.textContent = text
  log.appendChild(div)
}

/* -------------------------------------------------------------- WebRTC call */
async function startCall (kind) {
  if (S.call.inCall) return
  if (!S.joined) return toast('Join a room first.', 'error')
  let stream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
      video: kind === 'video' ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false
    })
  } catch (err) {
    return toast('Camera/microphone unavailable: ' + err.message, 'error')
  }
  S.call.inCall = true
  S.call.kind = kind
  S.call.muted = false
  S.call.camOff = false
  S.call.localStream = stream
  addTile('local', S.nick + ' (you)', stream, true)
  window.app.send({ cmd: 'call-join', kind })
  renderCallUI()
  reconcilePcs()
}

function hangUp (opts = {}) {
  if (!S.call.inCall && !S.call.localStream) return
  for (const [id] of S.call.pcs) closePc(id)
  if (S.call.localStream) {
    for (const t of S.call.localStream.getTracks()) t.stop()
  }
  S.call.inCall = false
  S.call.kind = null
  S.call.localStream = null
  S.call.muted = false
  S.call.camOff = false
  removeTile('local')
  if (!opts.silent) window.app.send({ cmd: 'call-leave' })
  renderCallUI()
}

function toggleMute () {
  if (!S.call.localStream) return
  S.call.muted = !S.call.muted
  for (const t of S.call.localStream.getAudioTracks()) t.enabled = !S.call.muted
  renderCallUI()
}

function toggleCam () {
  if (!S.call.localStream || S.call.kind !== 'video') return
  S.call.camOff = !S.call.camOff
  for (const t of S.call.localStream.getVideoTracks()) t.enabled = !S.call.camOff
  refreshTileAvatar('local')
  renderCallUI()
}

function onCallParticipants () {
  renderCallUI()
  renderPeers()
  if (!S.call.inCall) return
  reconcilePcs()
}

// Deterministic offerer: the peer with the lexicographically smaller id
// offers first, so two sides never glare at each other.
function reconcilePcs () {
  const ids = new Set(S.call.participants.map((p) => p.id))
  for (const p of S.call.participants) {
    if (p.id === S.selfId) continue
    if (!S.call.pcs.has(p.id) && S.selfId < p.id) {
      makeOffer(p.id).catch((err) => toast('Call setup failed: ' + err.message, 'error'))
    }
  }
  for (const [id] of S.call.pcs) {
    if (!ids.has(id)) closePc(id)
  }
}

function isParticipant (id) {
  return S.call.participants.some((p) => p.id === id)
}

function participantNick (id) {
  const p = S.call.participants.find((x) => x.id === id) || S.peers.find((x) => x.id === id)
  return p ? p.nick : 'peer'
}

function createPc (peerId) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS })
  const entry = { pc, pendingIce: [], remoteStream: null }
  S.call.pcs.set(peerId, entry)

  if (S.call.localStream) {
    for (const track of S.call.localStream.getTracks()) pc.addTrack(track, S.call.localStream)
  }

  pc.onicecandidate = (e) => {
    if (e.candidate) {
      window.app.send({ cmd: 'signal', to: peerId, data: { kind: 'ice', candidate: e.candidate.toJSON() } })
    }
  }
  pc.ontrack = (e) => {
    entry.remoteStream = (e.streams && e.streams[0]) || entry.remoteStream
    if (entry.remoteStream) addTile(peerId, participantNick(peerId), entry.remoteStream, false)
  }
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') closePc(peerId)
  }
  return entry
}

async function makeOffer (peerId) {
  const entry = createPc(peerId)
  await entry.pc.setLocalDescription()
  window.app.send({ cmd: 'signal', to: peerId, data: { kind: 'offer', sdp: entry.pc.localDescription.sdp } })
}

async function onSignal (from, data) {
  if (!S.call.inCall || !data || !isParticipant(from)) return
  let entry = S.call.pcs.get(from)

  if (data.kind === 'offer') {
    if (entry && entry.pc.signalingState === 'have-local-offer') {
      // rare glare: the lower id wins, the other side rolls back
      if (from > S.selfId) return
      await entry.pc.setLocalDescription({ type: 'rollback' })
    }
    entry = entry || createPc(from)
    await entry.pc.setRemoteDescription({ type: 'offer', sdp: data.sdp })
    await flushIce(entry)
    await entry.pc.setLocalDescription()
    window.app.send({ cmd: 'signal', to: from, data: { kind: 'answer', sdp: entry.pc.localDescription.sdp } })
  } else if (data.kind === 'answer') {
    if (!entry) return
    await entry.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp })
    await flushIce(entry)
  } else if (data.kind === 'ice') {
    if (entry && entry.pc.remoteDescription) {
      await entry.pc.addIceCandidate(data.candidate).catch(() => {})
    } else {
      ;(entry || createPc(from)).pendingIce.push(data.candidate)
    }
  }
}

async function flushIce (entry) {
  while (entry.pendingIce.length) {
    const c = entry.pendingIce.shift()
    await entry.pc.addIceCandidate(c).catch(() => {})
  }
}

function closePc (peerId) {
  const entry = S.call.pcs.get(peerId)
  if (!entry) return
  try { entry.pc.close() } catch {}
  S.call.pcs.delete(peerId)
  removeTile(peerId)
}

/* --------------------------------------------------------------- call UI */
function renderCallUI () {
  const inAnyCall = S.call.participants.length > 0
  $('call-area').classList.toggle('hidden', !inAnyCall && !S.call.inCall)

  $('btn-video').classList.toggle('hidden', S.call.inCall)
  $('btn-audio').classList.toggle('hidden', S.call.inCall)
  $('btn-hangup').classList.toggle('hidden', !S.call.inCall)
  $('btn-video').disabled = !S.joined
  $('btn-audio').disabled = !S.joined

  $('btn-mute').textContent = S.call.muted ? '🔇 Unmute' : '🎙️ Mute'
  $('btn-mute').classList.toggle('off', S.call.muted)
  $('btn-cam').textContent = S.call.camOff ? '📷 Start video' : '📹 Stop video'
  $('btn-cam').classList.toggle('off', S.call.camOff)
  $('btn-cam').style.display = S.call.kind === 'video' ? '' : 'none'

  const others = S.call.participants.filter((p) => p.id !== S.selfId).length
  $('call-hint').textContent = S.call.inCall
    ? `${S.call.kind} call · ${others} other${others === 1 ? '' : 's'} connected — you can start a game while talking`
    : (inAnyCall ? 'A call is running — join in!' : '')
}

function addTile (id, label, stream, isLocal) {
  let tile = $('tile-' + id)
  if (!tile) {
    tile = document.createElement('div')
    tile.className = 'tile'
    tile.id = 'tile-' + id

    const video = document.createElement('video')
    video.autoplay = true
    video.playsInline = true
    if (isLocal) video.muted = true
    tile.appendChild(video)

    const avatar = document.createElement('div')
    avatar.className = 'tile-avatar'
    avatar.style.display = 'none'
    avatar.textContent = initials(label)
    tile.appendChild(avatar)

    const tag = document.createElement('div')
    tag.className = 'tile-label'
    tag.textContent = label
    tile.appendChild(tag)

    $('tiles').appendChild(tile)
  }
  const video = tile.querySelector('video')
  if (video.srcObject !== stream) video.srcObject = stream
  refreshTileAvatar(id)
}

function refreshTileAvatar (id) {
  const tile = $('tile-' + id)
  if (!tile) return
  const video = tile.querySelector('video')
  const avatar = tile.querySelector('.tile-avatar')
  const hasLiveVideo = video.srcObject &&
    video.srcObject.getVideoTracks().some((t) => t.readyState === 'live' && t.enabled)
  avatar.style.display = hasLiveVideo ? 'none' : 'flex'
}

function removeTile (id) {
  const tile = $('tile-' + id)
  if (!tile) return
  const video = tile.querySelector('video')
  if (video) video.srcObject = null
  tile.remove()
}

/* ------------------------------------------------------------------- game */
function onGameState (state) {
  const prevId = S.game && S.game.id
  S.game = state

  if (state && state.id !== S.lastGameId) {
    // a brand new game started somewhere in the room
    S.lastGameId = state.id
    S.myAnswerQ = -1
    S.myPick = -1
    switchTab('game')
    sysLine('⚡ Blitz Quiz started')
  }
  if (state && state.phase === 'aborted' && prevId === state.id) {
    sysLine('⚡ Game ended' + (state.reason ? `: ${state.reason}` : ''))
  }
  renderGame()
  renderTabBadges()
  renderPeers()
}

function isPlayer () {
  return !!(S.game && S.game.players && S.game.players.some((p) => p.id === S.selfId))
}

function isHost () {
  return !!(S.game && S.game.host === S.selfId)
}

function sendAnswer (index) {
  if (!S.game || S.game.phase !== 'question' || !isPlayer()) return
  if (S.myAnswerQ === S.game.qIndex) return
  S.myAnswerQ = S.game.qIndex
  S.myPick = index
  window.app.send({ cmd: 'game-action', action: { kind: 'answer', index } })
  renderGame()
}

let countdownTimer = null
function armCountdown (endsAt, totalMs) {
  if (countdownTimer) clearInterval(countdownTimer)
  countdownTimer = null
  if (!endsAt) return
  const tick = () => {
    const fill = document.querySelector('.timer-fill')
    const label = $('timer-label')
    if (!fill) {
      clearInterval(countdownTimer)
      countdownTimer = null
      return
    }
    const left = Math.max(0, endsAt - Date.now())
    fill.style.width = Math.min(100, (100 * left) / totalMs) + '%'
    fill.classList.toggle('low', left < 5000)
    if (label) label.textContent = Math.ceil(left / 1000) + 's'
  }
  tick()
  countdownTimer = setInterval(tick, 200)
}

function renderGame () {
  const panel = $('quiz-panel')
  const g = S.game
  $('btn-game').disabled = !S.joined || !!(g && ['waiting', 'question', 'reveal'].includes(g.phase))

  if (!g) {
    panel.innerHTML = ''
    const wrap = document.createElement('div')
    wrap.className = 'game-wrap text-center pt-16'
    wrap.innerHTML = `
      <div class="text-5xl mb-4">⚡</div>
      <h2 class="text-2xl font-bold mb-2">Blitz Quiz</h2>
      <p class="text-slate-400 mb-6">5 questions, everyone answers at once.<br/>100 pts per correct answer + up to 50 speed bonus. 2–4 players.</p>
    `
    const btn = document.createElement('button')
    btn.className = 'px-6 py-3 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-900 font-semibold transition disabled:opacity-40'
    btn.textContent = 'Start a game'
    btn.disabled = !S.joined
    btn.onclick = () => window.app.send({ cmd: 'game-start' })
    wrap.appendChild(btn)
    if (!S.joined) {
      const p = document.createElement('p')
      p.className = 'text-sm text-slate-500 mt-3'
      p.textContent = 'Join a room first.'
      wrap.appendChild(p)
    }
    panel.appendChild(wrap)
    armCountdown(0)
    return
  }

  const wrap = document.createElement('div')
  wrap.className = 'game-wrap'
  panel.innerHTML = ''
  panel.appendChild(wrap)

  // ---- header row: phase + scores -------------------------------------
  const header = document.createElement('div')
  header.className = 'flex items-start gap-4 mb-4'

  const titleBox = document.createElement('div')
  titleBox.className = 'flex-1'
  const phaseTitle = {
    waiting: 'Game starting…',
    question: `Question ${g.qIndex + 1} of ${g.qTotal}`,
    reveal: 'Answer revealed',
    final: 'Final results',
    aborted: 'Game ended'
  }[g.phase] || 'Blitz Quiz'
  titleBox.innerHTML = `<h2 class="text-xl font-bold">${phaseTitle}</h2>`
  const sub = document.createElement('p')
  sub.className = 'text-sm text-slate-400'
  sub.textContent = isPlayer() ? (isHost() ? 'You are the host' : `Host: ${nickOf(g.host)}`) : 'You are spectating this game'
  titleBox.appendChild(sub)
  header.appendChild(titleBox)

  const scoreBox = document.createElement('div')
  scoreBox.className = 'game-card !p-3 min-w-[190px]'
  const st = document.createElement('div')
  st.className = 'text-xs font-semibold uppercase tracking-wider text-slate-500 mb-1'
  st.textContent = 'Scores'
  scoreBox.appendChild(st)
  const sorted = [...(g.players || [])].sort((a, b) => (g.scores?.[b.id] || 0) - (g.scores?.[a.id] || 0))
  for (const p of sorted) {
    const row = document.createElement('div')
    row.className = 'score-row' + (p.id === S.selfId ? ' me' : '')
    row.innerHTML = `<span class="flex-1 truncate"></span><span class="font-mono font-semibold">${g.scores?.[p.id] || 0}</span>`
    row.firstElementChild.textContent = p.nick + (p.id === g.host ? ' 👑' : '')
    scoreBox.appendChild(row)
  }
  header.appendChild(scoreBox)
  wrap.appendChild(header)

  // ---- body per phase --------------------------------------------------
  const card = document.createElement('div')
  card.className = 'game-card'
  wrap.appendChild(card)

  if (g.phase === 'waiting') {
    card.innerHTML = '<p class="text-slate-300">Waiting for the first question…</p>'
    armCountdown(0)
  } else if (g.phase === 'question') {
    renderQuestion(card, g)
  } else if (g.phase === 'reveal') {
    renderReveal(card, g)
  } else if (g.phase === 'final') {
    renderFinal(card, g)
  } else if (g.phase === 'aborted') {
    renderAborted(card, g)
  }

  // ---- footer controls --------------------------------------------------
  const footer = document.createElement('div')
  footer.className = 'flex gap-2 mt-4'
  wrap.appendChild(footer)

  if (isHost() && g.phase === 'question') {
    const skip = mkBtn('Skip question ⏭', () => window.app.send({ cmd: 'game-action', action: { kind: 'next' } }))
    footer.appendChild(skip)
  }
  if (isHost() && ['question', 'reveal'].includes(g.phase)) {
    const end = mkBtn('End game', () => window.app.send({ cmd: 'game-end' }), true)
    footer.appendChild(end)
  }
  const back = mkBtn('Back to chat', () => switchTab('chat'))
  footer.appendChild(back)
}

function renderQuestion (card, g) {
  const timer = document.createElement('div')
  timer.className = 'flex items-center gap-3 mb-4'
  timer.innerHTML = `
    <div class="timer-track flex-1"><div class="timer-fill" style="width:100%"></div></div>
    <span id="timer-label" class="text-sm font-mono text-slate-400 w-8 text-right"></span>`
  card.appendChild(timer)
  armCountdown(g.endsAt, 20000)

  const q = document.createElement('h3')
  q.className = 'text-lg font-semibold mb-4'
  q.textContent = g.question || '…'
  card.appendChild(q)

  const grid = document.createElement('div')
  grid.className = 'grid grid-cols-1 sm:grid-cols-2 gap-3'
  const answered = S.myAnswerQ === g.qIndex
  ;(g.options || []).forEach((opt, i) => {
    const b = document.createElement('button')
    b.className = 'opt-btn'
    b.textContent = opt
    if (answered && S.myPick === i) b.classList.add('opt-picked')
    if (answered || !isPlayer()) b.disabled = true
    b.onclick = () => sendAnswer(i)
    grid.appendChild(b)
  })
  card.appendChild(grid)

  const foot = document.createElement('p')
  foot.className = 'text-sm text-slate-400 mt-4'
  if (!isPlayer()) foot.textContent = 'Spectating — watch what the players pick.'
  else if (answered) foot.textContent = 'Answer locked in ✔ — waiting for the others…'
  else foot.textContent = 'Pick an answer!'
  card.appendChild(foot)

  const answeredBox = document.createElement('div')
  answeredBox.className = 'flex flex-wrap gap-2 mt-3'
  for (const p of g.players || []) {
    const chip = document.createElement('span')
    const done = (g.answered || []).includes(p.id)
    chip.className = 'badge' + (done ? ' badge-call' : '')
    chip.textContent = (done ? '✓ ' : '… ') + p.nick
    answeredBox.appendChild(chip)
  }
  card.appendChild(answeredBox)
}

function renderReveal (card, g) {
  const timer = document.createElement('div')
  timer.className = 'flex items-center gap-3 mb-4'
  timer.innerHTML = `
    <div class="timer-track flex-1"><div class="timer-fill" style="width:100%"></div></div>
    <span id="timer-label" class="text-sm font-mono text-slate-400 w-8 text-right"></span>`
  card.appendChild(timer)
  armCountdown(g.endsAt, 6000)

  const q = document.createElement('h3')
  q.className = 'text-lg font-semibold mb-4'
  q.textContent = g.question || ''
  card.appendChild(q)

  const myResult = (g.results || {})[S.selfId]
  const grid = document.createElement('div')
  grid.className = 'grid grid-cols-1 sm:grid-cols-2 gap-3'
  ;(g.options || []).forEach((opt, i) => {
    const b = document.createElement('button')
    b.className = 'opt-btn'
    b.disabled = true
    if (i === g.correct) b.classList.add('opt-correct')
    else if (myResult && myResult.index === i) b.classList.add('opt-wrong')
    b.textContent = opt
    grid.appendChild(b)
  })
  card.appendChild(grid)

  const lines = document.createElement('div')
  lines.className = 'mt-4 space-y-1'
  for (const p of g.players || []) {
    const r = (g.results || {})[p.id]
    const line = document.createElement('div')
    line.className = 'text-sm ' + (r && r.correct ? 'text-emerald-300' : 'text-slate-400')
    line.textContent = r
      ? `${p.nick}: ${r.correct ? `correct +${r.points}` : 'wrong +0'}`
      : `${p.nick}: no answer +0`
    lines.appendChild(line)
  }
  card.appendChild(lines)
}

function renderFinal (card, g) {
  armCountdown(0)
  const winners = new Set(g.winners || [])
  const banner = document.createElement('div')
  banner.className = 'text-center mb-5'
  const names = (g.players || []).filter((p) => winners.has(p.id)).map((p) => p.nick).join(' & ')
  banner.innerHTML = `<div class="text-4xl mb-2">🏆</div><h3 class="text-2xl font-bold"></h3>`
  banner.querySelector('h3').textContent = winners.size ? `${names} win${winners.size > 1 ? '' : 's'}!` : 'Game over'
  card.appendChild(banner)

  const sorted = [...(g.players || [])].sort((a, b) => (g.scores?.[b.id] || 0) - (g.scores?.[a.id] || 0))
  for (const p of sorted) {
    const row = document.createElement('div')
    row.className = 'score-row text-base' + (p.id === S.selfId ? ' me' : '')
    row.innerHTML = `<span class="flex-1 truncate"></span><span class="font-mono font-bold">${g.scores?.[p.id] || 0}</span>`
    row.firstElementChild.textContent = (winners.has(p.id) ? '🏆 ' : '') + p.nick
    card.appendChild(row)
  }

  if (isHost()) {
    const again = document.createElement('button')
    again.className = 'mt-5 w-full py-3 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-900 font-semibold transition'
    again.textContent = 'Play again'
    again.onclick = () => window.app.send({ cmd: 'game-start' })
    card.appendChild(again)
  }
}

function renderAborted (card, g) {
  armCountdown(0)
  card.innerHTML = `<p class="text-slate-300 mb-1">The game ended.</p>`
  const r = document.createElement('p')
  r.className = 'text-sm text-slate-500'
  r.textContent = g.reason || ''
  card.appendChild(r)
  if (isHost() || g.host === S.selfId) {
    const again = document.createElement('button')
    again.className = 'mt-4 px-5 py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-900 font-semibold transition'
    again.textContent = 'Start a new game'
    again.onclick = () => window.app.send({ cmd: 'game-start' })
    card.appendChild(again)
  }
}

function mkBtn (label, onClick, danger = false) {
  const b = document.createElement('button')
  b.className = 'side-btn !w-auto inline-block' + (danger ? ' side-btn-danger' : '')
  b.textContent = label
  b.onclick = onClick
  return b
}

function nickOf (id) {
  const p = S.peers.find((x) => x.id === id) || (S.game && (S.game.players || []).find((x) => x.id === id))
  return p ? p.nick : 'peer'
}

/* ------------------------------------------------------------------ chess */
// The worker owns the rules (chess.js) and sends us a view with the board,
// whose turn it is, and the legal moves for our pieces. The renderer only
// draws it and sends { from, to, promotion } back.
const FILES = 'abcdefgh'
const GLYPH = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' }

function switchGameTab (tab) {
  S.gameTab = tab
  $('gtab-chess').classList.toggle('tab-active', tab === 'chess')
  $('gtab-quiz').classList.toggle('tab-active', tab === 'quiz')
  $('chess-panel').classList.toggle('hidden', tab !== 'chess')
  $('quiz-panel').classList.toggle('hidden', tab !== 'quiz')
}

function onChessState (msg) {
  const prev = S.chess.session
  S.chess = { session: msg.session || null, invite: msg.invite || null, pending: msg.pending || null }
  const s = S.chess.session
  if (!s || !prev || prev.gameId !== s.gameId || prev.ply !== s.ply) S.chessSel = null
  if ((msg.invite && !(prev && S.chess.invite)) || (s && (!prev || prev.gameId !== s.gameId))) {
    switchGameTab('chess')
  }
  renderTabBadges()
  renderChess()
}

function chessButton (label, onClick, kind = 'primary') {
  const b = document.createElement('button')
  b.className = kind === 'primary'
    ? 'px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-900 font-semibold transition disabled:opacity-40'
    : 'px-4 py-2 rounded-lg bg-slate-800 border border-slate-700 hover:border-emerald-400 transition disabled:opacity-40'
  b.textContent = label
  b.onclick = onClick
  return b
}

function chessStatusText (s) {
  const them = s.opponentNick
  if (s.desync) return { text: '⚠️ Boards out of sync (' + s.desync.reason + '). Start a new game.', bad: true }
  if (s.status === 'checkmate') return { text: `Checkmate — ${s.winner === s.myColor ? 'you win' : them + ' wins'}!` }
  if (s.status === 'resigned') return { text: s.resignedBy === s.myColor ? `You resigned — ${them} wins.` : `${them} resigned — you win!` }
  if (s.status === 'stalemate') return { text: 'Stalemate — draw.' }
  if (s.status === 'draw') return { text: 'Draw.' }
  const check = s.inCheck ? ' — check!' : ''
  return { text: (s.myTurn ? 'Your move' : `${them} to move`) + check }
}

function renderChess () {
  const panel = $('chess-panel')
  if (!panel) return
  panel.innerHTML = ''
  const { session: s, invite, pending } = S.chess

  if (invite) {
    const box = document.createElement('div')
    box.className = 'chess-banner'
    const mine = invite.white === S.selfId ? 'white' : 'black'
    box.innerHTML = `<span><b></b> challenges you to chess — you'd play <b>${mine}</b>.</span>`
    box.querySelector('b').textContent = invite.nick
    const row = document.createElement('div')
    row.className = 'flex gap-2'
    row.appendChild(chessButton('Accept', () => window.app.send({ cmd: 'chess-accept' })))
    row.appendChild(chessButton('Decline', () => window.app.send({ cmd: 'chess-decline' }), 'ghost'))
    box.appendChild(row)
    panel.appendChild(box)
  }
  if (pending) {
    const box = document.createElement('div')
    box.className = 'chess-banner'
    box.textContent = `Waiting for ${pending.nick} to accept…`
    panel.appendChild(box)
  }

  if (!s) {
    const wrap = document.createElement('div')
    wrap.className = 'game-wrap text-center pt-8'
    wrap.innerHTML = `
      <div class="text-5xl mb-4">♟️</div>
      <h2 class="text-2xl font-bold mb-2">Chess</h2>
      <p class="text-slate-400 mb-6">Two players, no host. Both devices check every move.</p>`
    const others = S.peers.filter((p) => !p.self)
    if (!S.joined) {
      wrap.appendChild(Object.assign(document.createElement('p'), { className: 'text-sm text-slate-500', textContent: 'Join a room first.' }))
    } else if (others.length === 0) {
      wrap.appendChild(Object.assign(document.createElement('p'), { className: 'text-sm text-slate-500', textContent: 'Waiting for someone to join the room…' }))
    } else if (!invite) {
      const row = document.createElement('div')
      row.className = 'flex gap-2 justify-center items-center'
      const sel = document.createElement('select')
      sel.id = 'chess-opponent'
      sel.className = 'px-3 py-2 rounded-lg bg-slate-800 border border-slate-700'
      for (const p of others) sel.appendChild(Object.assign(document.createElement('option'), { value: p.id, textContent: p.nick }))
      row.appendChild(sel)
      const btn = chessButton('Challenge', () => window.app.send({ cmd: 'chess-invite', to: sel.value }))
      btn.disabled = !!pending
      row.appendChild(btn)
      wrap.appendChild(row)
    }
    panel.appendChild(wrap)
    return
  }

  const wrap = document.createElement('div')
  wrap.className = 'chess-wrap'

  // header
  const head = document.createElement('div')
  head.className = 'mb-3'
  const players = document.createElement('div')
  players.className = 'text-sm text-slate-400'
  players.textContent = `⚪ ${s.whiteNick}${s.myColor === 'w' ? ' (you)' : ''}  vs  ⚫ ${s.blackNick}${s.myColor === 'b' ? ' (you)' : ''}` +
    (s.opponentOnline ? '' : '  · opponent offline')
  const st = chessStatusText(s)
  const status = document.createElement('div')
  status.className = 'text-lg font-semibold ' + (st.bad ? 'text-rose-300' : '')
  status.textContent = st.text
  head.appendChild(status)
  head.appendChild(players)
  if (s.lastRejected && !s.desync) {
    const r = document.createElement('div')
    r.className = 'text-xs text-amber-300 mt-1'
    r.textContent = `Rejected a move from ${s.opponentNick}: ${s.lastRejected.reason}`
    head.appendChild(r)
  }
  wrap.appendChild(head)

  const body = document.createElement('div')
  body.className = 'flex gap-4 flex-wrap items-start'

  // board
  const board = document.createElement('div')
  board.className = 'chess-board'
  const flip = s.myColor === 'b'
  const targets = new Map() // square -> move
  if (S.chessSel && s.legal[S.chessSel]) for (const m of s.legal[S.chessSel]) targets.set(m.to, m)
  for (let ri = 0; ri < 8; ri++) {
    for (let fi = 0; fi < 8; fi++) {
      const r = flip ? 7 - ri : ri
      const f = flip ? 7 - fi : fi
      const sq = FILES[f] + (8 - r)
      const piece = s.board[r][f]
      const cell = document.createElement('button')
      cell.className = 'chess-sq ' + ((r + f) % 2 === 0 ? 'light' : 'dark')
      cell.dataset.sq = sq
      if (s.lastMove && (s.lastMove.from === sq || s.lastMove.to === sq)) cell.classList.add('last')
      if (S.chessSel === sq) cell.classList.add('sel')
      if (targets.has(sq)) cell.classList.add(piece ? 'capture' : 'target')
      if (s.inCheck && piece === s.turn + 'k') cell.classList.add('check')
      if (piece) {
        const span = document.createElement('span')
        span.className = 'chess-piece ' + (piece[0] === 'w' ? 'pw' : 'pb')
        span.textContent = GLYPH[piece[1]]
        cell.appendChild(span)
      }
      if (fi === 0) cell.appendChild(Object.assign(document.createElement('i'), { className: 'coord-r', textContent: String(8 - r) }))
      if (ri === 7) cell.appendChild(Object.assign(document.createElement('i'), { className: 'coord-f', textContent: FILES[f] }))
      cell.onclick = () => onChessClick(sq, targets)
      board.appendChild(cell)
    }
  }
  body.appendChild(board)

  // side: moves + controls
  const side = document.createElement('div')
  side.className = 'chess-side'
  const promoRow = document.createElement('label')
  promoRow.className = 'text-sm text-slate-400 flex items-center gap-2 mb-3'
  promoRow.textContent = 'Promote to'
  const promo = document.createElement('select')
  promo.className = 'px-2 py-1 rounded bg-slate-800 border border-slate-700'
  for (const [v, l] of [['q', 'Queen'], ['r', 'Rook'], ['b', 'Bishop'], ['n', 'Knight']]) {
    promo.appendChild(Object.assign(document.createElement('option'), { value: v, textContent: l, selected: S.chessPromo === v }))
  }
  promo.onchange = () => { S.chessPromo = promo.value }
  promoRow.appendChild(promo)
  side.appendChild(promoRow)

  const moves = document.createElement('ol')
  moves.className = 'chess-moves'
  for (let i = 0; i < s.history.length; i += 2) {
    const li = document.createElement('li')
    li.textContent = `${s.history[i]}${s.history[i + 1] ? '   ' + s.history[i + 1] : ''}`
    moves.appendChild(li)
  }
  side.appendChild(moves)

  const ctl = document.createElement('div')
  ctl.className = 'flex gap-2 mt-3 flex-wrap'
  const over = s.status !== 'active' || !!s.desync
  if (s.status === 'active') ctl.appendChild(chessButton('Resign', () => { if (confirm('Resign this game?')) window.app.send({ cmd: 'chess-resign' }) }, 'ghost'))
  const ng = chessButton(over ? 'Rematch' : 'New game', () => window.app.send({ cmd: 'chess-new' }), over ? 'primary' : 'ghost')
  ng.disabled = !!pending || (!over && s.opponentOnline)
  ng.title = ng.disabled && !pending ? 'Finish or resign the current game first' : ''
  ctl.appendChild(ng)
  side.appendChild(ctl)

  body.appendChild(side)
  wrap.appendChild(body)
  panel.appendChild(wrap)
}

function onChessClick (sq, targets) {
  const s = S.chess.session
  if (!s || !s.myTurn) return
  if (S.chessSel && targets.has(sq)) {
    const m = targets.get(sq)
    const needsPromo = s.legal[S.chessSel].some((x) => x.to === sq && x.promotion)
    window.app.send({ cmd: 'chess-move', move: { from: S.chessSel, to: sq, ...(needsPromo ? { promotion: S.chessPromo } : {}) } })
    void m
    S.chessSel = null
  } else if (s.legal[sq]) {
    S.chessSel = S.chessSel === sq ? null : sq
  } else {
    S.chessSel = null
  }
  renderChess()
}


/* ---------------------------------------------------------------- about */
let aboutCache = null

async function loadAbout () {
  if (aboutCache) return aboutCache
  if (!window.app.getAbout) return null
  aboutCache = await window.app.getAbout()
  return aboutCache
}

async function openAbout () {
  const a = await loadAbout()
  if (!a) return
  $('about-tagline').textContent = a.description
  const ver = 'Version ' + a.version + (a.commit ? '  ·  ' + a.commit : '')
  $('about-version').textContent = ver
  $('about-primal').textContent = a.author.primalDisplay
  $('about-ln').textContent = a.author.lightning
  $('about-npub').textContent = a.author.npub

  const qrs = $('about-qrs')
  qrs.innerHTML = ''
  for (const [key, q] of [['primal', a.qr.primal], ['zap', a.qr.zap]]) {
    if (!q || !q.dataUrl) continue
    const box = document.createElement('div')
    box.className = 'about-qr' + (key === 'zap' ? ' zap' : '')
    const img = document.createElement('img')
    img.src = q.dataUrl
    img.alt = q.label
    img.width = 140
    img.height = 140
    const lab = document.createElement('div')
    lab.className = 'qr-label'
    lab.textContent = q.label
    const cap = document.createElement('div')
    cap.className = 'qr-cap'
    cap.textContent = q.caption
    box.appendChild(img)
    box.appendChild(lab)
    box.appendChild(cap)
    qrs.appendChild(box)
  }

  const table = $('about-versions')
  table.innerHTML = ''
  const rows = [
    ['PearUp', a.version],
    ['Git commit', a.commit || '—'],
    ...Object.entries(a.versions).map(([k, v]) => [k, v || '—'])
  ]
  for (const [k, v] of rows) {
    const tr = document.createElement('tr')
    const td1 = document.createElement('td')
    td1.textContent = k
    const td2 = document.createElement('td')
    td2.textContent = v
    tr.appendChild(td1)
    tr.appendChild(td2)
    table.appendChild(tr)
  }

  $('about-modal').classList.remove('hidden')
}

function closeAbout () {
  $('about-modal').classList.add('hidden')
}

function wireAbout () {
  document.querySelectorAll('[data-open-about]').forEach((b) => { b.onclick = () => openAbout() })
  $('about-close').onclick = closeAbout
  $('about-modal').addEventListener('click', (e) => { if (e.target === $('about-modal')) closeAbout() })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('about-modal').classList.contains('hidden')) closeAbout()
  })
  document.querySelectorAll('.about-link[data-ext]').forEach((b) => {
    b.onclick = async () => {
      const a = await loadAbout()
      const url = a && a.author && a.author[b.dataset.ext]
      if (url && window.app.openExternal) window.app.openExternal(url)
    }
  })
  const copy = (id, getText) => {
    $(id).onclick = async () => {
      try {
        await navigator.clipboard.writeText(getText())
        toast('Copied.')
      } catch {
        toast(getText())
      }
    }
  }
  copy('about-copy-npub', () => $('about-npub').textContent)
  copy('about-copy-ln', () => $('about-ln').textContent)
}

/* ------------------------------------------------------------------ init */
function init () {
  $('room-input').value = randomRoomCode()
  $('btn-random-room').onclick = () => { $('room-input').value = randomRoomCode() }
  $('btn-join').onclick = doJoin
  $('room-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin() })
  $('nick-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin() })

  $('btn-leave').onclick = () => {
    hangUp({ silent: true })
    window.app.send({ cmd: 'leave' })
  }

  $('room-chip').onclick = async () => {
    try {
      await navigator.clipboard.writeText(S.room)
      toast('Room code copied — share it with friends.')
    } catch {
      toast('Room code: ' + S.room)
    }
  }

  $('tab-chat').onclick = () => switchTab('chat')
  $('tab-game').onclick = () => switchTab('game')

  $('chat-form').addEventListener('submit', (e) => {
    e.preventDefault()
    const text = $('chat-input').value.trim()
    if (!text) return
    $('chat-input').value = ''
    window.app.send({ cmd: 'chat', text })
  })

  $('btn-video').onclick = () => startCall('video')
  $('btn-audio').onclick = () => startCall('audio')
  $('btn-hangup').onclick = () => hangUp()
  $('btn-mute').onclick = toggleMute
  $('btn-cam').onclick = toggleCam

  $('btn-game').onclick = () => window.app.send({ cmd: 'game-start' })
  $('btn-chess').onclick = () => { switchTab('game'); switchGameTab('chess') }
  $('gtab-chess').onclick = () => switchGameTab('chess')
  $('gtab-quiz').onclick = () => switchGameTab('quiz')
  renderChess()

  renderGame()
  wireAbout()
}

init()
