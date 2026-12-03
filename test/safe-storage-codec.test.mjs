import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const { makeSafeStorageCodec, MAGIC } = createRequire(import.meta.url)('../electron/safe-storage-codec.js')

function xorCodecBackend (label = 'enc') {
  // Stand-in for OSCrypt: reversible, so we can check fallback paths.
  const prefix = Buffer.from(label)
  return {
    encrypt (text) {
      const b = Buffer.from(text, 'utf8')
      for (let i = 0; i < b.length; i++) b[i] ^= 0x5a
      return Buffer.concat([prefix, b])
    },
    decrypt (buf) {
      const b = Buffer.from(buf.subarray(prefix.length))
      for (let i = 0; i < b.length; i++) b[i] ^= 0x5a
      return b.toString('utf8')
    }
  }
}

test('async safeStorage encrypt/decrypt round-trips PUENC1 files', async () => {
  const backend = xorCodecBackend()
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text) => backend.encrypt(text),
    decryptStringAsync: async (buf) => ({ result: backend.decrypt(buf) })
  }
  const codec = makeSafeStorageCodec(safeStorage)
  const enc = await codec.encode('{"seed":"ab"}')
  assert.ok(enc.subarray(0, MAGIC.length).equals(MAGIC))
  assert.equal(await codec.decode(enc), '{"seed":"ab"}')
  assert.equal(await codec.decode(Buffer.from('plain')), 'plain')
})

test('falls back to sync decrypt when async throws or is unavailable', async () => {
  const backend = xorCodecBackend('sync')
  const throwing = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async () => { throw new Error('async encrypt down') },
    decryptStringAsync: async () => { throw new Error('async decrypt down') },
    isEncryptionAvailable: () => true,
    encryptString: (text) => backend.encrypt(text),
    decryptString: (buf) => backend.decrypt(buf)
  }
  const codec = makeSafeStorageCodec(throwing)
  const enc = await codec.encode('hello')
  assert.ok(enc.subarray(0, MAGIC.length).equals(MAGIC))
  assert.equal(await codec.decode(enc), 'hello')

  const noAsync = {
    isEncryptionAvailable: () => true,
    encryptString: (text) => backend.encrypt(text),
    decryptString: (buf) => backend.decrypt(buf)
  }
  const syncOnly = makeSafeStorageCodec(noAsync)
  const enc2 = await syncOnly.encode('again')
  assert.equal(await syncOnly.decode(enc2), 'again')
})

test('falls back to sync decrypt when async decrypt hangs past the timeout', { timeout: 10000 }, async () => {
  const backend = xorCodecBackend('hang')
  const hanging = {
    isAsyncEncryptionAvailable: () => new Promise(() => {}),
    encryptStringAsync: () => new Promise(() => {}),
    decryptStringAsync: () => new Promise(() => {}),
    isEncryptionAvailable: () => true,
    encryptString: (text) => backend.encrypt(text),
    decryptString: (buf) => backend.decrypt(buf)
  }
  const codec = makeSafeStorageCodec(hanging, { asyncTimeoutMs: 40 })
  const enc = await codec.encode('slow-ok')
  assert.equal(await codec.decode(enc), 'slow-ok')
})
