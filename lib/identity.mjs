// Persistent device identity and the signatures built on it.
//
// Hyperswarm connection keys are per-session (they change every time a room is
// opened), so they can't be used to recognise a returning person. Each app
// profile therefore owns one long-lived Ed25519 identity key:
//
//   - it signs the handshake of every connection (so a peer is who it says);
//   - blocks and owner bans are keyed by it, so they survive leaving,
//     rejoining and changing nickname;
//   - the room creator's identity key is the room's owner key, which signs the
//     ban list and key-rotation notices.
//
// A person who deletes their profile gets a new identity; only rotating the
// room words (see README) fully excludes them.
import b4a from 'b4a'
import sodium from 'sodium-universal'

const D_HELLO = b4a.from('pearup/v3/ident-hello')
const D_BANS = b4a.from('pearup/v3/bans')
const D_ROTATE = b4a.from('pearup/v3/rotate')

const D_PRESENCE = b4a.from('pearup/v3/presence')
const D_WIRE = b4a.from('pearup/v3/wire')

// A member's signed statement "in room <room>, member id <appId> is device <me>".
// Not bound to a connection, so it can travel in roster gossip to members who
// are not directly connected. It proves which device owns that member id, but
// the member id itself is only as trustworthy as the roster.
function presenceMessage (room, appId) {
  return b4a.concat([D_PRESENCE, b4a.from(String(room) + '/' + String(appId))])
}

export function signPresence (identity, room, appId) {
  return sign(identity, presenceMessage(room, appId))
}

export function verifyPresence (identHex, sigHex, room, appId) {
  return verify(identHex, sigHex, presenceMessage(room, appId))
}

export const IDENT_RE = /^[0-9a-f]{64}$/
export const SIG_RE = /^[0-9a-f]{128}$/

export function identityFromSeed (seed) {
  const publicKey = b4a.allocUnsafe(sodium.crypto_sign_PUBLICKEYBYTES)
  const secretKey = b4a.allocUnsafe(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_seed_keypair(publicKey, secretKey, seed)
  return { publicKey, secretKey, id: b4a.toString(publicKey, 'hex') }
}

export function generateIdentity () {
  const seed = b4a.allocUnsafe(32)
  sodium.randombytes_buf(seed)
  return identityFromSeed(seed)
}

function sign (identity, message) {
  const sig = b4a.allocUnsafe(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, message, identity.secretKey)
  return b4a.toString(sig, 'hex')
}

function verify (identHex, sigHex, message) {
  if (typeof identHex !== 'string' || !IDENT_RE.test(identHex)) return false
  if (typeof sigHex !== 'string' || !SIG_RE.test(sigHex)) return false
  try {
    return sodium.crypto_sign_verify_detached(b4a.from(sigHex, 'hex'), message, b4a.from(identHex, 'hex'))
  } catch {
    return false
  }
}

// ---- handshake: bound to this one connection (handshake hash + both noise keys + app id)
function helloMessage (handshakeHash, signerNoiseKey, peerNoiseKey, appId) {
  return b4a.concat([D_HELLO, handshakeHash, signerNoiseKey, peerNoiseKey, b4a.from(String(appId))])
}

export function signHello (identity, handshakeHash, ownNoiseKey, remoteNoiseKey, appId) {
  return sign(identity, helloMessage(handshakeHash, ownNoiseKey, remoteNoiseKey, appId))
}

export function verifyHello (identHex, sigHex, handshakeHash, remoteNoiseKey, ownNoiseKey, appId) {
  return verify(identHex, sigHex, helloMessage(handshakeHash, remoteNoiseKey, ownNoiseKey, appId))
}

// ---- owner-signed ban list. The signed text is a fixed-order JSON string.
export function canonicalBans (list) {
  const bans = [...list.bans].sort((a, b) => (a.ipk < b.ipk ? -1 : a.ipk > b.ipk ? 1 : 0))
  return JSON.stringify({
    v: 1,
    room: list.room,
    owner: list.owner,
    seq: list.seq,
    ts: list.ts,
    bans: bans.map((b) => ({ ipk: b.ipk, nick: b.nick, ts: b.ts }))
  })
}

export function signBans (identity, list) {
  return sign(identity, b4a.concat([D_BANS, b4a.from(canonicalBans(list))]))
}

export function verifyBans (list, sigHex) {
  if (!list || !IDENT_RE.test(list.owner)) return false
  return verify(list.owner, sigHex, b4a.concat([D_BANS, b4a.from(canonicalBans(list))]))
}

// ---- owner-signed "move to these new words" notice
function rotateMessage (r) {
  return b4a.concat([D_ROTATE, b4a.from(JSON.stringify([r.oldId, r.newId, r.invite, r.ts, r.owner]))])
}

export function signRotate (identity, r) {
  return sign(identity, rotateMessage(r))
}

export function verifyRotate (r, sigHex) {
  return verify(r.owner, sigHex, rotateMessage(r))
}

// ---- signed room wire envelopes (chat, leaving, roster, call signals, games)
function canonicalJson (v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map((x) => (x === undefined ? 'null' : canonicalJson(x))).join(',') + ']'
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}'
}

function wireMessage (room, msg) {
  const { wsig, wipk, ...body } = msg || {}
  return b4a.concat([D_WIRE, b4a.from(String(room) + '/' + canonicalJson(body))])
}

export function signWire (identity, room, msg) {
  return sign(identity, wireMessage(room, msg))
}

export function verifyWire (identHex, sigHex, room, msg) {
  return verify(identHex, sigHex, wireMessage(room, msg))
}
