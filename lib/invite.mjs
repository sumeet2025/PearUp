// Room invites: random words from the BIP39 English list.
//
//   standard (default)  6 words  = 66 bits of entropy  (6 x log2(2048))
//   high security      12 words  = 128 bits + BIP39 checksum
//
// Words are drawn uniformly at random (never chosen by the user). The standard
// invite has no checksum, so typos are caught by checking every word against
// the list and suggesting the nearest match; a 12-word invite also verifies
// its BIP39 checksum.
//
// From the words we derive, with a slow memory-hard KDF (Argon2id, ~0.5 s):
//
//   seed   = Argon2id(words, salt = H("pearup/v3/kdf-salt"))      64 bytes
//   topic  = H("pearup/v3/topic"  | seed)   public: announced on the DHT
//   secret = H("pearup/v3/secret" | seed)   private: room membership proof
//
// The topic is visible to everyone on the DHT, so an attacker can test word
// guesses offline against it. The KDF makes each guess cost ~0.5 s and 256 MiB
// of RAM, which is what makes a 66-bit invite acceptable.
//
// Short human-chosen codes still exist but only when explicitly requested
// (allowShort); they are guessable and use their own namespaces.
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import sodium from 'sodium-universal'
import { entropyToMnemonic, mnemonicToEntropy } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { roomTopic, normalizeRoomCode } from './topic.mjs'
import { roomKeys, decodeTicket, encodeTicket, keyHash } from './tree.mjs'

export const INVITE_WORDS_STANDARD = 6
export const INVITE_WORDS_HIGH = 12
export const INVITE_BITS = { standard: 66, high: 128 }

const NS_TOPIC = 'pearup/v3/topic'
const NS_SECRET = 'pearup/v3/secret'
const NS_SALT = 'pearup/v3/kdf-salt'
const NS_SHORT_SECRET = 'pearup/v2/short-secret'
const NS_LABEL = 'pearup/v3/label'
const NS_SIGN = 'pearup/v4/invite-sign'

// Argon2id: 3 passes over 256 MiB (libsodium "moderate"), about 0.5-0.6 s on a
// desktop CPU. Changing these changes every room's topic, so they are part of
// the protocol version (v3).
export const KDF = { ops: 3, mem: 256 * 1024 * 1024 }
let kdfParams = { ...KDF }

// tests only: cheaper parameters so the suite stays fast
export function _setKdfParamsForTests (p) {
  kdfParams = p ? { ...p } : { ...KDF }
  kdfCache.clear()
}

const WORD_SET = new Set(wordlist)
const kdfCache = new Map()

function h (ns, data) {
  return crypto.hash([b4a.from(ns), data])
}

function randomWordIndexes (n) {
  // uniform over 2048 words: 11 bits from a 16-bit draw, rejecting nothing
  // (2048 divides 65536 evenly, so masking is unbiased)
  const bytes = crypto.randomBytes(n * 2)
  const out = []
  for (let i = 0; i < n; i++) out.push(((bytes[2 * i] << 8) | bytes[2 * i + 1]) & 0x7ff)
  return out
}

export function generateInvite (strength = 'standard') {
  let words
  if (strength === 'high') {
    words = entropyToMnemonic(crypto.randomBytes(16), wordlist).split(' ')
  } else {
    words = randomWordIndexes(INVITE_WORDS_STANDARD).map((i) => wordlist[i])
  }
  return { phrase: words.join(' '), words, mode: strength === 'high' ? 'high' : 'standard' }
}

// Slow: ~0.5 s and 256 MiB at the real parameters. Results are cached.
export function deriveInviteKeys (phrase) {
  const key = String(phrase).trim().split(/\s+/).join(' ')
  const hit = kdfCache.get(key)
  if (hit) return hit
  const seed = b4a.allocUnsafe(64)
  const salt = h(NS_SALT, b4a.alloc(0)).subarray(0, sodium.crypto_pwhash_SALTBYTES)
  sodium.crypto_pwhash(seed, b4a.from(key), salt, kdfParams.ops, kdfParams.mem, sodium.crypto_pwhash_ALG_ARGON2ID13)
  // `sign` seeds an Ed25519 key pair for personal invites (invite-tree rooms):
  // the joiner signs its join record with it, so the record proves the words
  // were known without anyone else being able to forge it.
  const keys = { topic: h(NS_TOPIC, seed), secret: h(NS_SECRET, seed), sign: h(NS_SIGN, seed) }
  seed.fill(0)
  kdfCache.set(key, keys)
  if (kdfCache.size > 32) kdfCache.delete(kdfCache.keys().next().value)
  return keys
}

export function deriveShortKeys (code) {
  const room = normalizeRoomCode(code)
  if (!room) throw new Error('Room code is required')
  return { topic: roomTopic(room), secret: h(NS_SHORT_SECRET, b4a.from(room)) }
}

// A short, non-secret label for UI and room ids ("1a2b3c4d"), derived from the topic.
export function roomLabel (topic) {
  return b4a.toString(h(NS_LABEL, topic), 'hex').slice(0, 8)
}

export const INVITE_SCHEME = 'pearup://join/'

// pearup://join/word-word-...-word  (the QR code and share link carry this)
// A personal invite (invite-tree room) also carries the inviter's signed note
// as ?t=<ticket>.
export function inviteLink (phrase, note = null) {
  return INVITE_SCHEME + String(phrase).trim().split(/\s+/).join('-') + (note ? '?t=' + encodeTicket(note) : '')
}

// The signed ticket from a pearup:// link, or null.
export function ticketFromLink (text) {
  const m = /[?&]t=([A-Za-z0-9_-]{20,2000})/.exec(String(text || ''))
  return m ? decodeTicket(m[1]) : null
}

// Strip a pearup:// link down to its words; plain words pass through.
export function stripInviteLink (text) {
  const t = String(text || '').trim()
  const m = /^pearup:(?:\/\/)?(?:join\/)?(.*)$/i.exec(t)
  if (!m) return t
  let rest = m[1]
  try { rest = decodeURIComponent(rest) } catch {}
  return rest.replace(/[?#].*$/, '')
}

function splitWords (text) {
  return stripInviteLink(text).toLowerCase().split(/[\s,\-_/+]+/).filter(Boolean)
}

function editDistance (a, b, cap) {
  if (Math.abs(a.length - b.length) > cap) return cap + 1
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    let min = i
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (cur[j] < min) min = cur[j]
    }
    if (min > cap) return cap + 1
    prev = cur
  }
  return prev[b.length]
}

// Nearest word in the list (edit distance <= 2), else a prefix match.
export function suggestWord (word) {
  if (word.length < 2) return null
  let best = null
  let bestD = 3
  for (const w of wordlist) {
    const d = editDistance(word, w, 2)
    if (d < bestD || (d === bestD && best && w.length === word.length && best.length !== word.length)) {
      best = w
      bestD = d
    }
  }
  if (best && bestD <= 2 && !(bestD === 2 && word.length < 5)) return best
  for (const w of wordlist) if (w.length > word.length && w.startsWith(word)) return w
  return null
}

// Accepts 6 or 12 words, separated by spaces/hyphens/commas/newlines, any case,
// or a pearup://join/<words-hyphenated> link.
export function parseInvite (text) {
  const words = splitWords(text)
  if (words.length === 0) {
    return { ok: false, code: 'empty', error: 'Enter the invite words (6 words, or 12 for a high-security room).' }
  }
  if (words.length !== INVITE_WORDS_STANDARD && words.length !== INVITE_WORDS_HIGH) {
    return {
      ok: false,
      code: 'length',
      error: `An invite has ${INVITE_WORDS_STANDARD} words (or ${INVITE_WORDS_HIGH} for high security) — you entered ${words.length}.`
    }
  }
  for (let i = 0; i < words.length; i++) {
    if (!WORD_SET.has(words[i])) {
      const s = suggestWord(words[i])
      return {
        ok: false,
        code: 'unknown-word',
        index: i,
        suggestion: s,
        error: `Word ${i + 1} ("${words[i].slice(0, 20)}") is not in the word list${s ? ` — did you mean "${s}"?` : '.'}`
      }
    }
  }
  const phrase = words.join(' ')
  if (words.length === INVITE_WORDS_HIGH) {
    try {
      mnemonicToEntropy(phrase, wordlist)
    } catch {
      return {
        ok: false,
        code: 'checksum',
        error: 'These 12 words don\'t form a valid invite (checksum mismatch). Check for a typo or swapped words.'
      }
    }
  }
  return { ok: true, phrase, words, mode: words.length === INVITE_WORDS_HIGH ? 'high' : 'standard' }
}

// Is this input an attempt at an invite (>= 3 word-like tokens) rather than a short code?
export function looksLikeInvite (text) {
  return splitWords(text).length >= 3
}

// Shared by the room core and the room manager: turn a join command into keys.
// Returns { ok: true, keys, kind, mode, secretText, id } or { ok: false, error, code }.
export function resolveJoin (cmd) {
  cmd = cmd || {}
  if (cmd.tree) {
    // invite-tree room: the hidden room key (never typed) gives topic + secret
    const t = cmd.tree
    if (!/^[0-9a-f]{8}$/.test(t.room || '') || !/^[0-9a-f]{64}$/.test(t.key || '')) return { ok: false, code: 'tree', error: 'This saved room is damaged.' }
    return { ok: true, keys: roomKeys(t.key), kind: 'tree', mode: 'tree', secretText: '', id: t.room }
  }
  if (cmd.invite) {
    const parsed = parseInvite(cmd.invite)
    if (!parsed.ok) return parsed
    const keys = deriveInviteKeys(parsed.phrase) // slow KDF (~0.5 s), cached
    const ticket = ticketFromLink(cmd.invite)
    if (ticket) {
      if (keyHash(b4a.toString(keys.secret, 'hex')) !== ticket.b.kh) return { ok: false, code: 'ticket', error: 'The words and the rest of this invite link do not match. Copy the whole link again.' }
      if (ticket.b.exp <= Date.now()) return { ok: false, code: 'expired', error: `This invite expired on ${new Date(ticket.b.exp).toLocaleString()}. Ask for a new one.` }
    }
    return { ok: true, keys, kind: 'invite', mode: parsed.mode, secretText: parsed.phrase, id: roomLabel(keys.topic), ticket }
  }
  const raw = cmd.code || cmd.room
  if (raw) {
    const code = normalizeRoomCode(raw)
    if (!code) return { ok: false, code: 'empty', error: 'Enter an invite first.' }
    if (cmd.allowShort !== true) {
      return {
        ok: false,
        code: 'short-not-allowed',
        error: 'That is not a valid invite. Short codes are guessable and must be enabled explicitly.'
      }
    }
    const keys = deriveShortKeys(code)
    return { ok: true, keys, kind: 'short', mode: 'short', secretText: code, id: roomLabel(keys.topic) }
  }
  return { ok: false, code: 'empty', error: 'Enter an invite first.' }
}
