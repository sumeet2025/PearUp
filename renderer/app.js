/*
 * PearUp — renderer application.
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
  active: null, // id of the room shown in the main view
  rooms: new Map(), // id -> per-room store (see ensureRoom)
  saved: [], // saved rooms from the local store
  pendingActivate: null,
  freshRooms: new Set(), // rooms added by this session's create/join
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

const MAX_TOASTS = 3 // at most this many show at once; the oldest goes first
function toast (text, level = 'info') {
  const box = $('toasts')
  // the same message twice in a row only restarts the first one
  for (const t of [...box.children]) if (t.textContent === text) t.remove()
  const el = document.createElement('div')
  el.className = 'toast' + (level === 'error' ? ' toast-error' : '')
  el.textContent = text
  box.appendChild(el)
  while (box.children.length > MAX_TOASTS) box.firstElementChild.remove()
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
  $('tab-tree').classList.toggle('tab-active', tab === 'tree')
  $('chat-panel').classList.toggle('hidden', tab !== 'chat')
  $('game-panel').classList.toggle('hidden', tab !== 'game')
  $('tree-panel').classList.toggle('hidden', tab !== 'tree')
  if (tab === 'tree') renderTree()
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
/* ------------------------------------------------------------------ rooms */
// Several rooms can be open at once. Each has its own worker-side swarm; the
// renderer keeps a store per room and "activates" one at a time into S.*.
function send (cmd) {
  window.app.send({ room: S.active, ...cmd })
}

function roomTitle (R) {
  return (R && R.name) || (R && R.id ? 'Room ' + R.id : 'Room')
}

function ensureRoom (id) {
  let R = S.rooms.get(id)
  if (!R) {
    R = {
      id, name: '', max: null, owner: false, kind: 'invite', mode: 'standard', invite: '',
      selfId: null, joined: false, connecting: false, peerCount: 0, offlineCount: 0, unread: 0,
      ownerKey: '', iAmOwner: false, bans: [], tree: null, treeData: null,
      peers: [], chat: [], blocked: [], call: [], game: null, chess: null
    }
    S.rooms.set(id, R)
  }
  return R
}

function activeRoom () {
  return S.active ? S.rooms.get(S.active) : null
}

async function refreshSaved () {
  const r = await window.app.rooms('list')
  if (r && r.ok) {
    S.saved = r.rooms
    if (r.nick && !$('nick-input').value) $('nick-input').value = r.nick
  }
  renderSaved()
  renderRoomsStrip()
}

function fmtAgo (ts) {
  const d = Date.now() - ts
  if (d < 60000) return 'just now'
  if (d < 3600000) return Math.floor(d / 60000) + ' min ago'
  if (d < 86400000) return Math.floor(d / 3600000) + ' h ago'
  return new Date(ts).toLocaleDateString()
}

function nickOrWarn () {
  const nick = $('nick-input').value.trim()
  if (!nick) { toast('Pick a nickname first.', 'error'); $('nick-input').focus(); return null }
  S.nick = nick
  window.app.rooms('setNick', nick)
  return nick
}

function setJoinStatus (text, error = false) {
  const el = $('join-status')
  el.textContent = text
  el.className = 'text-sm mt-4 h-5 ' + (error ? 'text-rose-400' : 'text-slate-400')
}

function doCreate () {
  const nick = nickOrWarn()
  if (!nick) return
  const name = $('create-name').value.trim() || `${nick}'s room`
  S.pendingActivate = '*'
  setJoinStatus('Creating the room…')
  window.app.send({
    cmd: 'create', nick, name,
    max: Number($('create-max').value),
    strength: $('create-strength').value,
    type: $('create-type').value === 'words' ? 'words' : 'tree'
  })
}

function doJoin () {
  const nick = nickOrWarn()
  if (!nick) return
  const text = $('invite-input').value.trim()
  if (!text) return setJoinStatus('Paste the invite words (or scan the QR code).', true)
  S.pendingActivate = '*'
  setJoinStatus('Looking for the room…')
  if ($('allow-short').checked) {
    window.app.send({ cmd: 'join', nick, code: text, allowShort: true })
  } else {
    window.app.send({ cmd: 'join', nick, invite: text })
  }
}

function openSaved (rec, { activate = true } = {}) {
  const live = S.rooms.get(rec.id)
  if (live && (live.joined || live.connecting)) return activate && activateRoom(rec.id)
  const nick = $('nick-input').value.trim() || S.nick
  if (!nick) return toast('Pick a nickname first.', 'error')
  S.nick = nick
  if (activate) S.pendingActivate = rec.id
  setJoinStatus(`Opening ${rec.name || 'room'}…`)
  window.app.send({
    cmd: 'join', nick,
    ...(rec.kind === 'tree' ? { tree: rec.tree } : rec.kind === 'short' ? { code: rec.invite, allowShort: true } : { invite: rec.invite }),
    owner: rec.owner, name: rec.name, max: rec.max, blocked: rec.blocked, saved: true,
    ownerKey: rec.ownerKey || undefined, bans: rec.bans || undefined
  })
}

async function forgetRoom (rec) {
  if (!await appConfirm(`Forget "${rec.name || rec.id}"? You'll need ${rec.kind === 'tree' ? 'a new invite' : 'the invite words'} to join it again.`, { title: 'Forget room', ok: 'Forget', danger: true })) return
  if (S.rooms.has(rec.id)) send({ cmd: 'leave', room: rec.id })
  window.app.rooms('forget', rec.id).then(refreshSaved)
}

function leaveRoomNow (id) {
  send({ cmd: 'leave', room: id })
}

function renderSaved () {
  const ul = $('saved-rooms')
  ul.innerHTML = ''
  $('saved-box').classList.toggle('hidden', S.saved.length === 0)
  for (const rec of S.saved) {
    const R = S.rooms.get(rec.id)
    const live = R && (R.joined || R.connecting)
    const li = document.createElement('li')
    li.className = 'saved-row'
    const left = document.createElement('div')
    left.className = 'flex-1 min-w-0'
    const nm = document.createElement('div')
    nm.className = 'nm truncate'
    nm.textContent = (rec.name || 'Room ' + rec.id) + (rec.owner ? ' 👑' : '')
    const sub = document.createElement('div')
    sub.className = 'sub'
    sub.textContent = (live ? 'connected' : 'last used ' + fmtAgo(rec.lastUsed)) +
      (rec.max && rec.max < ROOM_HARD_MAX ? ` · up to ${rec.max}` : '') + (rec.kind === 'tree' ? ' · personal invites' : rec.kind === 'short' ? ' · short code' : rec.mode === 'high' ? ' · 12 words' : '')
    left.appendChild(nm)
    left.appendChild(sub)
    li.appendChild(left)
    if (R && R.unread > 0) {
      const b = document.createElement('span')
      b.className = 'unread-badge'
      b.textContent = String(R.unread)
      li.appendChild(b)
    }
    const open = document.createElement('button')
    open.className = 'mini-btn'
    open.textContent = live ? 'Switch' : 'Open'
    open.onclick = () => openSaved(rec)
    li.appendChild(open)
    if (live) {
      const lv = document.createElement('button')
      lv.className = 'mini-btn'
      lv.textContent = 'Leave'
      lv.title = 'Disconnect but keep it in your list'
      lv.onclick = () => leaveRoomNow(rec.id)
      li.appendChild(lv)
    }
    const fg = document.createElement('button')
    fg.className = 'mini-btn danger'
    fg.textContent = 'Forget'
    fg.onclick = () => forgetRoom(rec)
    li.appendChild(fg)
    ul.appendChild(li)
  }
}

function renderRoomsStrip () {
  const ul = $('rooms-strip')
  ul.innerHTML = ''
  let total = 0
  for (const R of S.rooms.values()) {
    if (!R.joined && !R.connecting) continue
    total += R.unread
    const li = document.createElement('li')
    const b = document.createElement('button')
    b.className = 'room-pill' + (R.id === S.active ? ' active' : '')
    const dot = document.createElement('span')
    dot.className = 'status-dot ' + (R.joined ? 'on' : 'busy')
    const nm = document.createElement('span')
    nm.className = 'truncate'
    nm.textContent = roomTitle(R)
    b.appendChild(dot)
    b.appendChild(nm)
    if (R.unread > 0) {
      const u = document.createElement('span')
      u.className = 'unread-badge'
      u.textContent = String(R.unread)
      b.appendChild(u)
    }
    b.onclick = () => activateRoom(R.id)
    li.appendChild(b)
    ul.appendChild(li)
  }
  document.title = total > 0 ? `(${total}) PearUp` : 'PearUp — P2P chat, calls & games'
}

function showMain () {
  $('join-screen').classList.add('hidden')
  $('main-screen').classList.remove('hidden')
}

function showHome () {
  $('main-screen').classList.add('hidden')
  $('join-screen').classList.remove('hidden')
  $('btn-back-room').classList.toggle('hidden', !S.active)
  renderSaved()
  setJoinStatus('')
}

function updateHeader () {
  const R = activeRoom()
  if (!R) return
  $('room-chip').textContent = '🔑 ' + roomTitle(R)
  $('room-chip').title = R.kind === 'tree' ? 'Open the invite tree' : ''
  $('room-chip').classList.toggle('pointer-events-none', R.kind !== 'tree')
  $('me-nick').textContent = '@' + (S.nick || '')
  const n = R.peerCount + 1
  $('conn-text').textContent = R.joined
    ? `online · ${R.peerCount} peer${R.peerCount === 1 ? '' : 's'}${R.max && R.max < ROOM_HARD_MAX ? ` · ${n}/${R.max}` : ''}` +
      (R.offlineCount ? ` · ${R.offlineCount} reconnecting…` : '')
    : R.connecting ? 'connecting…' : 'offline'
  const waiting = R.joined && R.offlineCount > 0 && R.peerCount === 0
  $('conn-dot').className = 'status-dot ' + (waiting ? 'busy' : R.joined ? 'on' : R.connecting ? 'busy' : '')
}

// Make `id` the room shown in the main view.
function activateRoom (id) {
  const R = S.rooms.get(id)
  if (!R) return
  if (S.active !== id) {
    if (S.call.inCall) {
      hangUp({})
      toast('Call ended because you switched rooms.')
    }
    resetLocalState()
    S.active = id
    S.selfId = R.selfId
    S.joined = R.joined
    S.peers = R.peers
    R.chat.forEach((m) => { S.chat.push(m); appendChat(m) })
    scrollChat()
    S.call.participants = R.call
    renderPeers()
    onCallParticipants()
    if (R.game) onGameState(R.game)
    if (R.chess) onChessState(R.chess)
    else renderChess()
    renderBlocked()
    renderOwnerBox()
    renderTreeTab()
    if (S.tab === 'tree' && R.kind !== 'tree') switchTab('chat')
    send({ cmd: 'state', room: id })
  }
  R.unread = 0
  window.app.rooms('touch', id).then(refreshSaved)
  showMain()
  updateHeader()
  renderRoomsStrip()
}

/* --------------------------------------------------------- worker events */
// Events for one room carry `room`. Cache them per room; apply them to the
// view only when that room is the active one.
window.app.onEvent((msg) => {
  try {
    route(msg)
  } catch (err) {
    console.error('event handler failed', msg && msg.ev, err)
  }
})

function route (msg) {
  if (msg.room) return onRoomEvent(ensureRoom(msg.room), msg)
  switch (msg.ev) {
    case 'worker-ready':
      send({ cmd: 'state' })
      autoReopen()
      break
    case 'invite-check':
      onInviteCheck(msg)
      break
    case 'join-error':
      S.pendingActivate = null
      setJoinStatus(msg.error, true)
      $('invite-hint').textContent = msg.error
      $('invite-hint').className = 'text-xs h-4 mt-1 mb-2 text-rose-400'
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
}

function onRoomEvent (R, msg) {
  const isActive = R.id === S.active
  switch (msg.ev) {
    case 'room-opened': {
      Object.assign(R, { name: msg.name || R.name, max: msg.max || R.max, owner: !!msg.owner, kind: msg.kind, mode: msg.mode, invite: msg.invite })
      R.ownerKey = msg.ownerKey || R.ownerKey
      R.iAmOwner = !!msg.iAmOwner
      R.treeData = msg.tree || null
      saveOpened(R)
      restoreSaved(R)
      const want = S.pendingActivate
      if (want === '*' || want === R.id || !S.active) {
        S.pendingActivate = null
        activateRoom(R.id)
      }
      renderRoomsStrip()
      break
    }
    case 'status':
      R.joined = !!msg.joined
      R.connecting = !!msg.connecting
      R.peerCount = msg.peerCount || 0
      R.offlineCount = msg.offlineCount || 0
      R.ownerKey = msg.ownerKey || ''
      R.iAmOwner = !!msg.iAmOwner
      if (msg.selfId) R.selfId = msg.selfId
      if (msg.name) R.name = msg.name
      if (msg.max) R.max = msg.max
      if (isActive) { S.joined = R.joined; S.selfId = R.selfId; updateHeader(); renderOwnerBox(); renderPeers() }
      renderRoomsStrip()
      break
    case 'room-meta':
      if (msg.name) R.name = msg.name
      if (msg.max) R.max = msg.max
      if (persistable(R)) window.app.rooms('setMeta', { id: R.id, name: R.name, max: R.max }).then(refreshSaved)
      if (isActive) updateHeader()
      renderRoomsStrip()
      break
    case 'peers':
      R.peers = msg.peers || []
      if (isActive) { S.peers = R.peers; renderPeers(); renderChess() }
      break
    case 'chat':
      R.chat.push(msg)
      if (R.chat.length > 500) R.chat.shift()
      if (isActive) onChat(msg)
      else if (!msg.self) { R.unread++; renderRoomsStrip(); renderSaved() }
      break
    case 'call':
      R.call = msg.participants || []
      if (isActive) { S.call.participants = R.call; onCallParticipants() }
      break
    case 'signal':
      if (isActive) onSignal(msg.from, msg.data).catch((err) => toast('Call error: ' + err.message, 'error'))
      break
    case 'game':
      R.game = msg.state
      if (isActive) onGameState(msg.state)
      break
    case 'chess':
      R.chess = msg
      if (isActive) onChessState(msg)
      break
    case 'blocked':
      R.blocked = msg.list || []
      if (persistable(R)) window.app.rooms('setBlocked', { id: R.id, list: R.blocked })
      if (isActive) renderBlocked()
      break
    case 'bans':
      R.bans = msg.list || []
      if (isActive) renderOwnerBox()
      break
    case 'room-state':
      // remember the pinned owner key and the owner's signed ban list for this room
      if (persistable(R)) window.app.rooms('setOwnership', { id: R.id, ownerKey: msg.ownerKey || '', bans: msg.bans || null })
      break
    case 'removed':
      if (S.freshRooms.has(R.id)) window.app.rooms('forget', R.id).then(refreshSaved)
      toast(`Removed by owner: you were removed from ${roomTitle(R)} and can't rejoin it.`, 'error')
      setJoinStatus('Removed by owner. Ask them for access if this is a mistake.', true)
      S.pendingActivate = null
      break
    case 'security':
      toast(securityText(msg, R), 'error')
      break
    case 'room-full': {
      const wasFresh = S.freshRooms.has(R.id)
      toast(`"${msg.name || roomTitle(R)}" is full (limit ${msg.max}). Ask the owner to raise it or free a spot.`, 'error')
      setJoinStatus(`"${msg.name || 'That room'}" is full (limit ${msg.max}).`, true)
      if (wasFresh) window.app.rooms('forget', R.id).then(refreshSaved)
      S.pendingActivate = null
      break
    }
    case 'room-rotating':
      // the owner changed the room words (or the room moved to personal invites): follow
      if (isActive || msg.reason === 'admitted') S.pendingActivate = msg.to
      if (msg.reason === 'admitted') setJoinStatus('Invite accepted. Opening the room…')
      else if (msg.reason === 'upgraded') toast(`${roomTitle(R)} now uses personal invites. Moving over…`)
      else toast(`The owner changed the words of ${roomTitle(R)}. Moving to the new room…`)
      break
    case 'tree':
      R.tree = msg.view
      if (isActive) { renderTree(); renderTreeTab(); renderPeers(); renderOwnerBox() }
      break
    case 'tree-save':
      R.treeData = msg.tree
      window.app.rooms('setTree', { id: R.id, tree: msg.tree })
      break
    case 'tree-rekey':
      if (isActive) sysLine('🔑 The room key changed. Removed members can no longer reach the room.')
      break
    case 'invite-created':
      ;(R.inviteMsgs || (R.inviteMsgs = {}))[msg.id] = msg
      if (isActive) { openInvite(msg); renderTree() }
      break
    case 'join-error':
      // the join failed and no room was opened: show why on the home screen
      S.pendingActivate = null
      setJoinStatus(msg.error, true)
      $('invite-hint').textContent = msg.error
      $('invite-hint').className = 'text-xs h-4 mt-1 mb-2 text-rose-400'
      break
    case 'room-closed':
      closedRoom(R, msg)
      break
    case 'toast':
      if (isActive || msg.level === 'error') toast(msg.text, msg.level)
      break
  }
}

function securityText (msg, R) {
  const who = msg.nick ? msg.nick : msg.peer ? 'device ' + msg.peer : 'a device'
  const t = {
    'wrong-secret': 'A device without the room secret tried to connect and was refused.',
    unauthenticated: 'A device skipped the secret check and was refused.',
    'auth-timeout': 'A device never completed the secret check and was dropped.',
    oversized: `${who} sent an oversized message and was blocked.`,
    flood: `${who} was flooding the room and was blocked.`,
    malformed: `${who} sent malformed messages and was blocked.`,
    'bad-identity': 'A device claimed an identity it could not prove and was refused.',
    'no-hello': 'A device skipped the identity step and was refused.',
    'bad-bans': 'A ban list that was not signed by the room owner was ignored.',
    'bad-rotate': 'A key-change notice that was not signed by the room owner was ignored.',
    'owner-conflict': 'A device claimed to be the room owner; this device keeps the owner it already knows.',
    'invite-guess-lock': 'Too many wrong invite attempts. This device stops answering invites for 10 minutes.',
    'bad-gate': 'A device answered your invite for a different room and was ignored.',
    'handler-error': 'A bad message was ignored.'
  }
  return `${roomTitle(R)}: ${t[msg.kind] || 'A suspicious message was blocked.'}`
}

// What this device remembers about a room (local blocks, pinned owner, last
// owner-signed ban list) is applied as soon as it opens, however it was opened.
function restoreSaved (R) {
  const rec = S.saved.find((r) => r.id === R.id)
  if (!rec) return
  if ((rec.blocked && rec.blocked.length) || rec.ownerKey || rec.bans) {
    send({ cmd: 'restore', room: R.id, blocked: rec.blocked, ownerKey: rec.ownerKey || undefined, bans: rec.bans || undefined })
  }
}

function persistable (R) {
  return !!(R && (R.invite || R.kind === 'tree'))
}

async function saveOpened (R) {
  if (!persistable(R)) return
  if (R.kind === 'tree' && !R.treeData) return
  const known = S.saved.find((r) => r.id === R.id)
  if (!known) S.freshRooms.add(R.id)
  await window.app.rooms('upsert', {
    id: R.id, name: R.name, invite: R.invite, kind: R.kind, mode: R.mode,
    max: R.max, owner: R.owner, open: true, lastUsed: Date.now(),
    ...(R.kind === 'tree' ? { tree: R.treeData } : {})
  })
  await window.app.rooms('setOpen', { id: R.id, open: true })
  refreshSaved()
}

function closedRoom (R, msg) {
  const wasActive = R.id === S.active
  R.joined = false
  R.connecting = false
  S.rooms.delete(R.id)
  if (msg.reason === 'rotated' || msg.reason === 'upgraded' || msg.reason === 'admitted') {
    // the old words are retired: drop the old entry (the new room is saved when it opens)
    window.app.rooms('forget', R.id).then(refreshSaved)
  } else if (msg.reason !== 'shutdown') {
    window.app.rooms('setOpen', { id: R.id, open: false }).then(refreshSaved)
  }
  if (msg.reason === 'left') toast(`Left ${roomTitle(R)}. It stays in your list.`)
  if (wasActive) {
    hangUp({ silent: true })
    S.active = null
    resetLocalState()
    const next = [...S.rooms.values()].find((x) => x.joined || x.connecting)
    if (next) activateRoom(next.id)
    else showHome()
  }
  renderRoomsStrip()
  renderSaved()
}

// Re-open the rooms that were open when the app last closed.
async function autoReopen () {
  await refreshSaved()
  const nick = $('nick-input').value.trim()
  if (!nick) return
  S.nick = nick
  const open = S.saved.filter((r) => r.open)
  open.forEach((rec, i) => openSaved(rec, { activate: i === 0 }))
}

let inviteCheckSeq = 0
function onInviteCheck (m) {
  if (m.seq !== inviteCheckSeq) return
  const el = $('invite-hint')
  const cls = (c) => { el.className = 'text-xs h-4 mt-1 mb-2 ' + c }
  if ($('allow-short').checked) { el.textContent = 'Short code mode — easy to guess.'; return cls('text-amber-300') }
  if (m.state === 'ok') { el.textContent = `✓ Valid ${m.words}-word invite`; cls('text-emerald-400') } else if (m.state === 'error') { el.textContent = m.error; cls('text-rose-400') } else { el.textContent = ''; cls('text-slate-500') }
}

function onInviteInput () {
  const text = $('invite-input').value
  const seq = ++inviteCheckSeq
  send({ cmd: 'invite-check', text, seq })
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
  S.call.participants = []
  renderPeers()
  renderChess()
  renderOwnerBox()
  $('chat-log').innerHTML = ''
  renderGame()
}

/* ------------------------------------------------------------ invite modal */
function treeInviteIsOpen (R, inv) {
  if (!R || R.kind !== 'tree' || !inv || !inv.phrase || !inv.link || !inv.id) return false
  if (!inv.link.includes('?t=')) return false
  const row = R.tree && R.tree.invites && R.tree.invites.find((i) => i.id === inv.id)
  if (row) return row.status === 'open'
  return !!(inv.exp && inv.exp > Date.now())
}

// The one place to invite people: the Invite button in the header.
//  - invite-tree room, no argument: a dialog to pick a personal invite or (owner and
//    admins) a group link. Making one shows its words, QR code and link.
//  - `shown` (an invite message: a new one, or Show on a row of the Invites tab): its words.
//  - other rooms: the room's own words.
function showInviteChooser (R) {
  const v = R.tree
  const staff = !!v && (v.myRole === 'owner' || v.myRole === 'admin')
  const blocked = !!v && !v.canInvite
  $('invite-title').textContent = 'Invite to ' + roomTitle(R)
  $('invite-sub').textContent = blocked ? "You can't create invites in this room right now." : 'What kind of invite?'
  $('invite-result').classList.add('hidden')
  $('invite-choose').classList.remove('hidden')
  $('inv-type-group').classList.toggle('hidden', !staff) // group links: owner and admins only
  setInviteType(staff && S.inviteType === 'group' ? 'group' : 'personal')
  for (const id of ['tree-invite-6', 'tree-invite-12', 'group-invite-6', 'group-invite-12']) $(id).disabled = blocked
  $('tree-ttl').value = '86400000' // back to 1 day each time
  $('group-name').value = ''
  syncInviteTtl()
  groupRoomHint()
  $('inv-choose-note').textContent = blocked ? '' : !v ? '' : v.invitesLeft < 0 ? '' : `You have ${v.invitesLeft} personal invite${v.invitesLeft === 1 ? '' : 's'} left.`
  $('invite-modal').classList.remove('hidden')
}

function setInviteType (type) {
  S.inviteType = type
  $('inv-type-personal').classList.toggle('inv-type-on', type === 'personal')
  $('inv-type-group').classList.toggle('inv-type-on', type === 'group')
  $('inv-personal').classList.toggle('hidden', type !== 'personal')
  $('inv-group').classList.toggle('hidden', type !== 'group')
}

// 6 words can't last longer than 7 days
function syncInviteTtl () {
  const R = activeRoom()
  const blocked = !!(R && R.tree && !R.tree.canInvite)
  $('tree-invite-6').disabled = blocked || Number($('tree-ttl').value) > 7 * 86400e3
}

function makeInviteFromDialog (group, mode) {
  $('invite-sub').textContent = 'Creating the invite…'
  for (const id of ['tree-invite-6', 'tree-invite-12', 'group-invite-6', 'group-invite-12']) $(id).disabled = true
  if (group) createTreeInvite(mode, Number($('group-ttl').value), Number($('group-limit').value), $('group-name').value)
  else createTreeInvite(mode, Number($('tree-ttl').value))
}

async function openInvite (shown) {
  const R = activeRoom()
  if (!R) return
  if (shown && !shown.phrase) shown = null // a click event
  let inv = null
  if (R.kind === 'tree') {
    if (!shown) return showInviteChooser(R)
    // never hand out a used, expired, full or revoked link
    if (!treeInviteIsOpen(R, shown)) return toast('That invite is not open any more.')
    inv = shown
    S.modalInvite = { phrase: inv.phrase, link: inv.link }
  } else {
    if (!R.invite) return
    S.modalInvite = { phrase: R.invite, link: 'pearup://join/' + R.invite.split(' ').join('-') }
  }
  $('invite-title').textContent = (inv && inv.group ? (inv.label ? `Group link '${inv.label}' for ` : 'Group link for ') : 'Invite to ') + roomTitle(R)
  $('invite-choose').classList.add('hidden')
  $('invite-result').classList.remove('hidden')
  $('invite-another').classList.toggle('hidden', R.kind !== 'tree' || !!(R.tree && !R.tree.canInvite))
  const grid = $('invite-words')
  grid.innerHTML = ''
  if (R.kind === 'short') {
    $('invite-sub').textContent = 'Short code room — easy to guess. Create a new room for a private invite.'
    const d = document.createElement('div')
    d.className = 'invite-word'
    d.style.gridColumn = '1 / -1'
    d.textContent = R.invite
    grid.appendChild(d)
    $('invite-qr-box').classList.add('hidden')
    $('invite-save-qr').classList.add('hidden')
    $('invite-copy-link').classList.add('hidden')
  } else {
    const words = S.modalInvite.phrase.split(' ')
    $('invite-sub').textContent = `${words.length} words · ${words.length === 12 ? 128 : 66} bits of randomness` +
      (R.kind === 'tree' && inv
        ? (inv.group
            ? ` · Group link${inv.label ? ` '${inv.label}'` : ''} · ${inv.limit > 0 ? `up to ${inv.limit} people` : 'any number of people'} · until ${new Date(inv.exp).toLocaleString()}`
            : ` · personal invite, works once, valid until ${new Date(inv.exp).toLocaleString()}`)
        : '')
    grid.className = 'invite-grid mb-3' + (words.length === 12 ? ' words12' : '')
    words.forEach((w, i) => {
      const d = document.createElement('div')
      d.className = 'invite-word'
      const n = document.createElement('span')
      n.className = 'n'
      n.textContent = String(i + 1)
      const t = document.createElement('span')
      t.textContent = w
      d.appendChild(n)
      d.appendChild(t)
      grid.appendChild(d)
    })
    $('invite-copy-link').classList.remove('hidden')
    $('invite-save-qr').classList.remove('hidden')
    const link = S.modalInvite.link
    $('invite-link').textContent = link
    const qr = await window.app.inviteQr(link)
    $('invite-qr-box').classList.toggle('hidden', !qr)
    if (qr) $('invite-qr').src = qr
  }
  $('invite-modal').classList.remove('hidden')
}

function closeInvite () {
  $('invite-modal').classList.add('hidden')
  $('invite-qr').removeAttribute('src')
}

async function copyText (text, okMsg) {
  try {
    await navigator.clipboard.writeText(text)
    toast(okMsg)
  } catch {
    toast('Copy failed — select the words and copy them manually.', 'error')
  }
}

function saveQrPng () {
  const R = activeRoom()
  const src = $('invite-qr').src
  if (!R || !src) return
  const a = document.createElement('a')
  a.href = src
  a.download = 'pearup-invite-' + (R.id || 'room') + '.png'
  document.body.appendChild(a)
  a.click()
  a.remove()
  toast('QR saved as PNG. Anyone with that image can join — keep it private.')
}

/* ------------------------------------------------------------- QR scanning */
let scanner = null // see scanner.js: owns the camera stream and always releases it

function decodeQr (imageData) {
  if (typeof jsQR !== 'function') return null
  const r = jsQR(imageData.data, imageData.width, imageData.height, { inversionAttempts: 'attemptBoth' })
  return r && r.data ? r.data : null
}

function applyScanned (text) {
  $('invite-input').value = String(text).slice(0, 2400) // a link with its ticket is about 800 characters
  $('allow-short').checked = false
  onInviteInput()
  toast('Invite scanned.')
}

function getScanner () {
  if (scanner) return scanner
  const video = $('scan-video')
  const canvas = $('scan-canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  scanner = window.PearScanner.createScanner({
    getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
    video,
    requestFrame: (fn) => requestAnimationFrame(fn),
    cancelFrame: (id) => cancelAnimationFrame(id),
    readFrame: () => {
      if (!(video.readyState >= 2 && video.videoWidth)) return null
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      ctx.drawImage(video, 0, 0)
      return decodeQr(ctx.getImageData(0, 0, canvas.width, canvas.height))
    },
    onStatus: (t) => { $('scan-status').textContent = t },
    onFound: (text) => {
      $('scan-modal').classList.add('hidden')
      applyScanned(text)
    }
  })
  return scanner
}

async function openScan () {
  $('scan-modal').classList.remove('hidden')
  $('scan-status').textContent = 'Starting the camera…'
  await getScanner().start()
}

function closeScan () {
  if (scanner) scanner.stop() // stops every camera track, even if it was still starting
  $('scan-modal').classList.add('hidden')
}

async function scanFile (file) {
  if (!file) return
  try {
    const bmp = await createImageBitmap(file)
    const c = document.createElement('canvas')
    // downscale very large photos; QR decoding doesn't need > 1600 px
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height))
    c.width = Math.round(bmp.width * scale)
    c.height = Math.round(bmp.height * scale)
    const ctx = c.getContext('2d', { willReadFrequently: true })
    ctx.drawImage(bmp, 0, 0, c.width, c.height)
    const text = decodeQr(ctx.getImageData(0, 0, c.width, c.height))
    if (text && /^pearup:/i.test(text)) applyScanned(text)
    else toast(text ? 'That QR code is not a PearUp invite.' : 'No QR code found in that image.', 'error')
  } catch (err) {
    toast('Could not read that image: ' + err.message, 'error')
  }
}

/* ----------------------------------------------------------------- blocking */
function renderBlocked () {
  const R = activeRoom()
  const list = (R && R.blocked) || []
  $('blocked-box').classList.toggle('hidden', list.length === 0)
  const ul = $('blocked-list')
  ul.innerHTML = ''
  for (const b of list) {
    const li = document.createElement('li')
    li.className = 'flex items-center gap-2'
    const nm = document.createElement('span')
    nm.className = 'truncate flex-1'
    nm.textContent = `${b.nick} · ${b.key.slice(0, 8)}`
    nm.title = b.reason === 'user' ? 'Blocked by you' : 'Blocked automatically: ' + b.reason
    const un = document.createElement('button')
    un.className = 'mini-btn'
    un.textContent = 'Unblock'
    un.onclick = () => send({ cmd: 'peer-unblock', key: b.key })
    li.appendChild(nm)
    li.appendChild(un)
    ul.appendChild(li)
  }
}

function R_isOwner () {
  const R = activeRoom()
  return !!(R && R.iAmOwner)
}

// Owner-only panel: who is banned (with Unban) and the "kick and rotate" button.
function renderOwnerBox () {
  const R = activeRoom()
  const box = $('owner-box')
  if (!box) return
  const staff = !!(R && R.tree && (R.tree.myRole === 'owner' || R.tree.myRole === 'admin'))
  const show = !!(R && R.joined && (R.iAmOwner || staff))
  box.classList.toggle('hidden', !show)
  if (!show) return
  const isTree = R.kind === 'tree'
  $('btn-rotate').textContent = isTree ? '🔑 New room key' : '🔑 Kick & rotate words'
  $('btn-rotate').title = isTree ? 'Give everyone who is not removed a new hidden room key' : 'New room words for everyone who is not banned'
  $('btn-upgrade').classList.toggle('hidden', !(R.iAmOwner && (R.kind === 'invite' || R.kind === 'short')))
  const list = R.bans || []
  $('ban-title').textContent = list.length ? `Banned from this room (${list.length})` : 'Nobody is banned'
  const ul = $('ban-list')
  ul.innerHTML = ''
  for (const b of list) {
    const li = document.createElement('li')
    li.className = 'flex items-center gap-2'
    const nm = document.createElement('span')
    nm.className = 'truncate flex-1'
    nm.textContent = `${b.nick} · ${b.ipk.slice(0, 8)}`
    const un = document.createElement('button')
    un.className = 'mini-btn'
    un.textContent = 'Unban'
    un.onclick = () => send({ cmd: 'peer-unban', key: b.ipk })
    li.appendChild(nm)
    li.appendChild(un)
    ul.appendChild(li)
  }
}

async function rotateWords () {
  const R = activeRoom()
  if (!R) return
  if (R.kind === 'tree') {
    if (!await appConfirm('Give every member who is not removed a new hidden room key?\n\nNobody has to re-share anything. Removed members, and anyone holding only the old key, can no longer reach the room.', { title: 'Rotate room key', ok: 'Rotate key' })) return
    return send({ cmd: 'rekey' })
  }
  if (!R.iAmOwner) return
  if (!await appConfirm('Kick and rotate: create NEW room words?\n\nEveryone connected who is not banned is moved to the new words automatically. Anyone who is offline now, or who has only the old words, can no longer join. Do this when a banned person may come back with a new identity.', { title: 'Rotate room words', ok: 'Rotate words', danger: true })) return
  send({ cmd: 'rotate-words' })
}

/* ------------------------------------------------------------- invite tree */
async function upgradeRoom () {
  const R = activeRoom()
  if (!R || !R.iAmOwner) return
  if (!await appConfirm('Upgrade this room to personal invites?\n\nEveryone online now moves over automatically and keeps their place, listed as invited by you. From then on every member gets their own one-time invites, and the room keeps a signed record of who invited whom.\n\nMembers who are offline now move over the next time they open the room, as long as someone who already moved is online. Everyone needs PearUp 0.4.0 or newer. The old words stop working for new people.', { title: 'Upgrade room', ok: 'Upgrade' })) return
  send({ cmd: 'upgrade-room' })
}

// group: a use limit (0 = no limit) makes it a group link (owner and admins only)
function createTreeInvite (mode, ttl, group, label) {
  const name = group != null && label ? String(label).trim() : ''
  send({ cmd: 'invite-create', mode, ...(ttl ? { ttl } : {}), ...(group != null ? { group } : {}), ...(name ? { label: name } : {}) })
}

// The room's member limit is enforced by the members when someone connects, so it
// always wins over a group link's use limit. Say so when a link allows more.
const ROOM_HARD_MAX = 64 // "No limit" rooms: the most a room can hold
function groupRoomHint () {
  const R = activeRoom()
  const hint = $('group-room-hint')
  if (!R || !R.max || R.max >= ROOM_HARD_MAX) { hint.classList.add('hidden'); return }
  const lim = Number($('group-limit').value)
  const members = (R.peerCount || 0) + 1
  const left = Math.max(0, R.max - members)
  if (lim !== 0 && lim <= left) { hint.classList.add('hidden'); return }
  hint.textContent = `This room allows up to ${R.max} members (${left} ${left === 1 ? 'spot' : 'spots'} left). The room limit always wins: once the room is full, more people with this link are turned away.`
  hint.classList.remove('hidden')
}

// the owner's report settings: every input in the Rules tab carries its setting name in data-rule
function savePolicy () {
  const f = { cmd: 'tree-rules' }
  for (const inp of document.querySelectorAll('#pol-fields input[data-rule]')) f[inp.dataset.rule] = inp.type === 'checkbox' ? (inp.checked ? 1 : 0) : Number(inp.value)
  send(f)
}

async function resetPolicy () {
  if (await appConfirm('Set all report settings back to the defaults? Points people already have stay as they are.', { title: 'Reset report settings', ok: 'Reset' })) send({ cmd: 'tree-rules', reset: true })
}

function renderTreeTab () {
  const R = activeRoom()
  const isTree = !!(R && R.kind === 'tree')
  $('tab-tree').classList.toggle('hidden', !isTree)
  const n = isTree && R.tree ? R.tree.alerts.length : 0
  $('tree-dot').classList.toggle('hidden', n === 0)
  $('tree-dot').textContent = String(n)
}

function treeNick (v, ipk) {
  const n = v.nodes.find((x) => x.ipk === ipk)
  if (n && n.nick) return n.nick
  if (v.names && v.names[ipk]) return v.names[ipk] // people named in reports this device can read
  const live = (S.peers || []).find((p) => p.ident === ipk && p.nick)
  return live ? live.nick : ipk.slice(0, 8)
}

function el (tag, cls, text) {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text != null) e.textContent = text
  return e
}

function actBtn (label, title, fn, danger = false) {
  const b = el('button', 'mini-btn' + (danger ? ' danger' : ''), label)
  b.title = title
  b.onclick = fn
  return b
}

function descendants (v, ipk) {
  const out = []
  const walk = (p) => { for (const n of v.nodes) if (n.parent === p) { out.push(n); walk(n.ipk) } }
  walk(ipk)
  return out
}

/* ------------------------------------------------------------ in-app modals */
let confirmResolve = null
function closeConfirm (result) {
  const modal = $('confirm-modal')
  if (modal) modal.classList.add('hidden')
  const fn = confirmResolve
  confirmResolve = null
  if (fn) fn(!!result)
}

function appConfirm (message, { title = 'Confirm', ok = 'OK', cancel = 'Cancel', danger = false } = {}) {
  if (confirmResolve) closeConfirm(false)
  $('confirm-title').textContent = title
  $('confirm-body').textContent = message
  const okBtn = $('confirm-ok')
  okBtn.textContent = ok
  okBtn.classList.toggle('off', !!danger)
  $('confirm-cancel').textContent = cancel
  $('confirm-modal').classList.remove('hidden')
  okBtn.focus()
  return new Promise((resolve) => { confirmResolve = resolve })
}

let prunePending = null
function closePrune () {
  const modal = $('prune-modal')
  if (modal) modal.classList.add('hidden')
  prunePending = null
}

function submitPrune () {
  if (!prunePending) return
  const { target, branch } = prunePending
  const keep = [...$('prune-keep-list').querySelectorAll('input[type="checkbox"]:checked')].map((el) => el.value)
  const spam = !!$('prune-spam').checked
  closePrune()
  send({ cmd: 'tree-prune', target, branch, keep, spam })
}

// Remove one member, or their whole branch (optionally keeping some people).
function pruneDialog (node, branch) {
  const R = activeRoom()
  if (!R || !R.tree) return
  const v = R.tree
  const name = node.nick || node.ipk.slice(0, 8)
  const ds = branch ? descendants(v, node.ipk).filter((d) => !d.banned) : []
  prunePending = { target: node.ipk, branch: !!branch }

  $('prune-title').textContent = branch ? `Remove ${name} and branch` : `Remove ${name}`
  if (branch && ds.length) {
    $('prune-sub').textContent = `Remove ${name} and everyone they brought in. Unchecked people are removed; check anyone you want to keep.`
  } else if (branch) {
    $('prune-sub').textContent = `Remove ${name} from the room? Nobody is under them.`
  } else {
    $('prune-sub').textContent = `Remove ${name} from this room for everyone?\n\nThe people they invited stay. Everyone else moves to a new hidden room key automatically.`
  }

  const list = $('prune-keep-list')
  list.innerHTML = ''
  const box = $('prune-keep-box')
  box.classList.toggle('hidden', ds.length === 0)
  for (const d of ds) {
    const row = document.createElement('label')
    row.className = 'prune-row'
    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.value = d.ipk
    const info = document.createElement('span')
    const nick = document.createElement('span')
    nick.className = 'prune-row-name block'
    nick.textContent = d.nick || d.ipk.slice(0, 8)
    const meta = document.createElement('span')
    meta.className = 'prune-row-meta block'
    meta.textContent = `invited by ${treeNick(v, d.parent)}`
    info.appendChild(nick)
    info.appendChild(meta)
    row.appendChild(cb)
    row.appendChild(info)
    list.appendChild(row)
  }

  $('prune-spam').checked = false
  $('prune-modal').classList.remove('hidden')
  $('prune-cancel').focus()
}

// renderTree() and the Invite tree sub-tabs live in tree-ui.js

/* ------------------------------------------------------------------ peers */
function renderPeers () {
  const ul = $('participants')
  ul.innerHTML = ''
  const callIds = new Set(S.call.participants.map((p) => p.id))
  for (const p of S.peers) {
    const li = document.createElement('li')
    const offline = p.online === false
    li.className = 'peer-row' + (offline ? ' peer-offline' : '')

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
    if (offline) {
      const b = document.createElement('span')
      b.className = 'badge badge-offline'
      b.textContent = 'offline · reconnecting…'
      badges.appendChild(b)
    }
    if (p.isOwner) {
      const b = document.createElement('span')
      b.className = 'badge badge-host'
      b.textContent = '👑 owner'
      badges.appendChild(b)
    }
    if (p.role === 'admin') {
      const b = document.createElement('span')
      b.className = 'badge badge-admin'
      b.textContent = '🛡️ admin'
      badges.appendChild(b)
    }
    if (p.inTree === false && p.ident) {
      const b = document.createElement('span')
      b.className = 'badge badge-removed'
      b.textContent = 'not in the tree'
      b.title = 'This device has the room key but no invite record. The owner or an admin can remove it.'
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
    // a member we only know through gossip (no direct connection, e.g. across a
    // VPN) has no connection key, but its signed device identity still lets us
    // block or ban it
    if (!p.self && (p.key || p.ident)) {
      const blk = document.createElement('button')
      blk.className = 'block-btn mini-btn danger'
      blk.textContent = '⛔'
      blk.title = 'Block on this device only (' + (p.key || p.ident).slice(0, 8) + '): you stop seeing them, other members still do'
      blk.onclick = async () => {
        if (await appConfirm(`Block ${p.nick} on this device only?\n\nThis device disconnects them and ignores them from now on, even if they rejoin under another name. Other members are not affected.${R_isOwner() ? '\n\nTo remove them for everyone, use the 🔨 ban button.' : ''}`, { title: 'Block peer', ok: 'Block', danger: true })) {
          send({ cmd: 'peer-block', id: p.key || p.ident })
        }
      }
      li.appendChild(blk)
      const R = activeRoom()
      const node = R && R.tree && p.ident ? R.tree.nodes.find((n) => n.ipk === p.ident) : null
      if (node && node.canAct) {
        const ban = document.createElement('button')
        ban.className = 'block-btn mini-btn danger'
        ban.textContent = '🔨'
        ban.title = 'Remove from this room for everyone (you can also remove their whole branch in the Invite tree tab)'
        ban.onclick = () => pruneDialog(node, false)
        li.appendChild(ban)
      } else if (R_isOwner() && p.ident && !(R && R.kind === 'tree')) {
        const ban = document.createElement('button')
        ban.className = 'block-btn mini-btn danger'
        ban.textContent = '🔨'
        ban.title = 'Ban from this room (owner): removed for everyone, refused on rejoin'
        ban.onclick = async () => {
          if (await appConfirm(`Ban ${p.nick} from this room?\n\nThey are removed for every member and refused when they come back with the same link, even under a new name. You can unban them later.`, { title: 'Ban member', ok: 'Ban', danger: true })) {
            send({ cmd: 'peer-ban', id: p.ident })
          }
        }
        li.appendChild(ban)
      }
    }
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
  const R = activeRoom()
  if (!msg.self && R && R.kind === 'tree' && R.tree && R.tree.canReport) {
    const rb = document.createElement('button')
    rb.className = 'chat-report'
    rb.textContent = '🚩'
    const rules = (R.tree && R.tree.rules) || {}
    const stake = rules.stake ?? 5
    const bonus = rules.bonus ?? 5
    rb.title = `Report this message as spam (stakes ${stake} points)`
    rb.onclick = async () => {
      if (!await appConfirm(`Report this message from ${msg.nick} as spam?\n\nThis stakes ${stake} of your trust points. If the report is confirmed you get them back. The bonus of ${bonus} is paid only when the owner or an admin confirms the report, or removes the reported member for spam. If it is dismissed you lose them, but you can appeal.\n\nThe people who invited ${msg.nick}, the owner and admins, and a few members outside ${msg.nick}'s branch who may vote will see your report. ${msg.nick} won't.`, { title: 'Report message', ok: 'Report', danger: true })) return
      send({ cmd: 'tree-report', target: msg.from, uid: msg.id, text: String(msg.text).slice(0, 200), reason: 'spam' })
    }
    meta.appendChild(rb)
  }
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
  if (scanner) scanner.stop() // never hold the camera for the QR scanner while calling
  let stream
  const constraints = {
    audio: { echoCancellation: true, noiseSuppression: true },
    video: kind === 'video' ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false
  }
  try {
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints)
    } catch (err) {
      if (!err || err.name !== 'NotReadableError') throw err
      // the camera may still be being released by another window/app: retry once
      await new Promise((r) => setTimeout(r, 800))
      stream = await navigator.mediaDevices.getUserMedia(constraints)
    }
  } catch (err) {
    const busy = err && err.name === 'NotReadableError'
    return toast('Camera/microphone unavailable: ' + (err && err.message) +
      (busy ? ' — another app or window may be using the camera. Close it and try again.' : ''), 'error')
  }
  S.call.inCall = true
  S.call.kind = kind
  S.call.muted = false
  S.call.camOff = false
  S.call.localStream = stream
  addTile('local', S.nick + ' (you)', stream, true)
  send({ cmd: 'call-join', kind })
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
  if (!opts.silent) send({ cmd: 'call-leave' })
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
      send({ cmd: 'signal', to: peerId, data: { kind: 'ice', candidate: e.candidate.toJSON() } })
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
  send({ cmd: 'signal', to: peerId, data: { kind: 'offer', sdp: entry.pc.localDescription.sdp } })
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
    send({ cmd: 'signal', to: from, data: { kind: 'answer', sdp: entry.pc.localDescription.sdp } })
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
    switchGameTab('quiz')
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
  send({ cmd: 'game-action', action: { kind: 'answer', index } })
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
    btn.textContent = 'Start Blitz Quiz'
    btn.disabled = !S.joined
    btn.onclick = () => send({ cmd: 'game-start' })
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
    const skip = mkBtn('Skip question ⏭', () => send({ cmd: 'game-action', action: { kind: 'next' } }))
    footer.appendChild(skip)
  }
  if (isHost() && ['question', 'reveal'].includes(g.phase)) {
    const end = mkBtn('End game', () => send({ cmd: 'game-end' }), true)
    footer.appendChild(end)
  }
  const back = mkBtn('Back to chat', () => switchTab('chat'))
  footer.appendChild(back)
}

function renderQuestion (card, g) {
  const timer = document.createElement('div')
  timer.className = 'flex items-center gap-3 mb-4'
  timer.innerHTML = `
    <div class="timer-track flex-1"><div class="timer-fill"></div></div>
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
    <div class="timer-track flex-1"><div class="timer-fill"></div></div>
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
    again.onclick = () => send({ cmd: 'game-start' })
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
    again.onclick = () => send({ cmd: 'game-start' })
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
  if (s.status === 'active' && !s.opponentOnline) return { text: `⚠️ ${them} disconnected — waiting for them to reconnect…`, bad: true }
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
    row.appendChild(chessButton('Accept', () => send({ cmd: 'chess-accept' })))
    row.appendChild(chessButton('Decline', () => send({ cmd: 'chess-decline' }), 'ghost'))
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
    const others = S.peers.filter((p) => !p.self && p.online !== false)
    const away = S.peers.filter((p) => !p.self && p.online === false)
    if (!S.joined) {
      wrap.appendChild(Object.assign(document.createElement('p'), { className: 'text-sm text-slate-500', textContent: 'Join a room first.' }))
    } else if (others.length === 0 && away.length) {
      wrap.appendChild(Object.assign(document.createElement('p'), { className: 'text-sm text-amber-300', textContent: `${away.map((p) => p.nick).join(', ')} disconnected — waiting for them to reconnect…` }))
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
      const btn = chessButton('Play chess', () => send({ cmd: 'chess-invite', to: sel.value }))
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
  if (s.status === 'active') ctl.appendChild(chessButton('Resign', async () => { if (await appConfirm('Resign this game?', { title: 'Resign', ok: 'Resign', danger: true })) send({ cmd: 'chess-resign' }) }, 'ghost'))
  const ng = chessButton(over ? 'Rematch' : 'New game', () => send({ cmd: 'chess-new' }), over ? 'primary' : 'ghost')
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
    send({ cmd: 'chess-move', move: { from: S.chessSel, to: sq, ...(needsPromo ? { promotion: S.chessPromo } : {}) } })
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
  $('btn-create').onclick = doCreate
  $('btn-join').onclick = doJoin
  $('invite-input').addEventListener('input', onInviteInput)
  $('invite-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doJoin() } })
  $('allow-short').onchange = onInviteInput
  $('create-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') doCreate() })
  $('nick-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') doCreate() })
  $('btn-scan').onclick = openScan
  $('scan-close').onclick = closeScan
  $('btn-qr-file').onclick = () => $('qr-file').click()
  $('qr-file').onchange = (e) => { scanFile(e.target.files[0]); e.target.value = '' }
  $('btn-rooms').onclick = showHome
  $('btn-back-room').onclick = () => { if (S.active) activateRoom(S.active) }
  $('btn-leave').onclick = () => { if (S.active) leaveRoomNow(S.active) }

  // the room name opens the invite tree (the full Room details view comes with the redesign); it never makes invites
  $('room-chip').onclick = () => { const R = activeRoom(); if (R && R.kind === 'tree') switchTab('tree') }
  $('btn-invite').onclick = () => openInvite()
  $('inv-type-personal').onclick = () => setInviteType('personal')
  $('inv-type-group').onclick = () => { setInviteType('group'); groupRoomHint() }
  $('group-limit').onchange = () => groupRoomHint()
  $('tree-ttl').onchange = syncInviteTtl
  $('tree-invite-6').onclick = () => makeInviteFromDialog(false, 'standard')
  $('tree-invite-12').onclick = () => makeInviteFromDialog(false, 'high')
  $('group-invite-6').onclick = () => makeInviteFromDialog(true, 'standard')
  $('group-invite-12').onclick = () => makeInviteFromDialog(true, 'high')
  $('invite-another').onclick = () => { const R = activeRoom(); if (R) showInviteChooser(R) }
  $('invite-close').onclick = closeInvite
  $('invite-modal').addEventListener('click', (e) => { if (e.target === $('invite-modal')) closeInvite() })
  $('invite-copy-words').onclick = () => { if (S.modalInvite) copyText(S.modalInvite.phrase, 'Invite words copied.') }
  $('invite-copy-link').onclick = () => { if (S.modalInvite) copyText(S.modalInvite.link, 'Invite link copied.') }
  $('btn-upgrade').onclick = upgradeRoom
  $('tab-tree').onclick = () => switchTab('tree')
  initTreeUi()
  $('invite-save-qr').onclick = saveQrPng
  $('btn-rotate').onclick = rotateWords
  $('confirm-ok').onclick = () => closeConfirm(true)
  $('confirm-cancel').onclick = () => closeConfirm(false)
  $('confirm-close').onclick = () => closeConfirm(false)
  $('confirm-modal').addEventListener('click', (e) => { if (e.target === $('confirm-modal')) closeConfirm(false) })

  $('prune-ok').onclick = submitPrune
  $('prune-cancel').onclick = closePrune
  $('prune-close').onclick = closePrune
  $('prune-modal').addEventListener('click', (e) => { if (e.target === $('prune-modal')) closePrune() })

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    if (confirmResolve) { closeConfirm(false); return }
    if (prunePending) { closePrune(); return }
    closeInvite()
    closeScan()
  })

  refreshSaved()

  $('tab-chat').onclick = () => switchTab('chat')
  $('tab-game').onclick = () => switchTab('game')

  $('chat-form').addEventListener('submit', (e) => {
    e.preventDefault()
    const text = $('chat-input').value.trim()
    if (!text) return
    $('chat-input').value = ''
    send({ cmd: 'chat', text })
  })

  $('btn-video').onclick = () => startCall('video')
  $('btn-audio').onclick = () => startCall('audio')
  $('btn-hangup').onclick = () => hangUp()
  $('btn-mute').onclick = toggleMute
  $('btn-cam').onclick = toggleCam

  $('gtab-chess').onclick = () => switchGameTab('chess')
  $('gtab-quiz').onclick = () => switchGameTab('quiz')
  renderChess()

  renderGame()
  wireAbout()
}

// Several local copies at once: show which one this window is (dev launcher).
if (window.app.getInstanceLabel) {
  window.app.getInstanceLabel().then((label) => {
    if (!label) return
    for (const el of document.querySelectorAll('.instance-label')) {
      el.textContent = el.closest('aside') ? ` · Window: ${label}` : `Window: ${label}`
      el.classList.remove('hidden')
    }
  }).catch(() => {})
}

init()
