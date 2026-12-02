// Room code -> 32-byte Hyperswarm topic.
//
// Hyperswarm topics must be exactly 32 bytes. Room codes are free-form
// strings, so we hash a namespaced, normalised form of the code.
// (hypercore-crypto.discoveryKey() only accepts a 32-byte Hypercore key and
// throws for anything else — that was the original join crash.)
import b4a from 'b4a'
import crypto from 'hypercore-crypto'

export const TOPIC_NAMESPACE = 'pearup:room:'

export function normalizeRoomCode (code) {
  return String(code || '').trim().toLowerCase().slice(0, 64)
}

export function roomTopic (code) {
  const room = normalizeRoomCode(code)
  if (!room) throw new Error('Room code is required')
  return crypto.hash(b4a.from(TOPIC_NAMESPACE + room))
}
