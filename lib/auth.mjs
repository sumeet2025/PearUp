// Mutual room-secret proof, bound to one Hyperswarm connection.
//
// Both ends of a Noise connection share `handshakeHash` (unique per
// connection, never reused) and know each other's public key. Each side sends
//
//   proof = BLAKE2b-keyed(key = roomSecret,
//                         msg = "pearup/v2/auth" | handshakeHash | senderPublicKey)
//
// and verifies the other side's proof the same way. Properties:
//  - only holders of the room secret can produce a valid proof;
//  - a proof is useless on any other connection (handshake hash differs) and
//    can't be reflected back (it contains the sender's own public key);
//  - nothing is sent that reveals the secret.
import b4a from 'b4a'
import sodium from 'sodium-universal'

const DOMAIN = b4a.from('pearup/v2/auth')

export function makeProof (secret, handshakeHash, senderPublicKey) {
  const out = b4a.allocUnsafe(32)
  sodium.crypto_generichash(out, b4a.concat([DOMAIN, handshakeHash, senderPublicKey]), secret)
  return b4a.toString(out, 'hex')
}

export function verifyProof (secret, handshakeHash, remotePublicKey, proofHex) {
  if (typeof proofHex !== 'string' || proofHex.length !== 64 || !/^[0-9a-f]+$/.test(proofHex)) return false
  const expected = b4a.from(makeProof(secret, handshakeHash, remotePublicKey), 'hex')
  const got = b4a.from(proofHex, 'hex')
  return got.length === 32 && sodium.sodium_memcmp(expected, got)
}
