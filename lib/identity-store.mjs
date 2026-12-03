// Where the profile's device identity lives on disk (Electron main process / Node
// only: the Bare worker gets the seed over IPC and never touches the file).
import fs from 'node:fs'
import path from 'node:path'
import b4a from 'b4a'
import sodium from 'sodium-universal'
import { identityFromSeed } from './identity.mjs'

const plain = {
  encode: (text) => Buffer.from(text, 'utf8'),
  decode: (buf) => buf.toString('utf8')
}

// Load (or create) the profile's identity from `file`. `codec` lets the
// Electron app encrypt the seed with the OS keychain.
export async function loadOrCreateIdentity ({ file, codec = plain }) {
  try {
    const data = JSON.parse(await codec.decode(fs.readFileSync(file)))
    if (data && typeof data.seed === 'string' && /^[0-9a-f]{64}$/.test(data.seed)) {
      return { ...identityFromSeed(b4a.from(data.seed, 'hex')), seed: data.seed }
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      try { fs.renameSync(file, file + '.bad') } catch {}
    }
  }
  const seed = b4a.allocUnsafe(32)
  sodium.randombytes_buf(seed)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, await codec.encode(JSON.stringify({ version: 1, seed: b4a.toString(seed, 'hex') })), { mode: 0o600 })
  fs.renameSync(tmp, file)
  try { fs.chmodSync(file, 0o600) } catch {}
  return { ...identityFromSeed(seed), seed: b4a.toString(seed, 'hex') }
}

