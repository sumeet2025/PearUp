'use strict'

// Encrypt saved rooms and the device identity with Electron safeStorage
// (OS keychain). Prefer the async APIs (required from Electron 46); fall
// back to the still-present but deprecated sync methods if async is missing,
// throws, or does not finish in time. Existing PUENC1 files still decrypt.

const MAGIC = Buffer.from('PUENC1')
const DEFAULT_ASYNC_TIMEOUT_MS = 2000

function withTimeout (promise, ms, label) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(label)), ms)
    Promise.resolve(promise).then(
      (v) => { clearTimeout(t); resolve(v) },
      (e) => { clearTimeout(t); reject(e) }
    )
  })
}

function payloadOf (out) {
  if (typeof out === 'string') return out
  if (out && typeof out === 'object' && typeof out.result === 'string') return out.result
  return null
}

function asBuffer (value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(value)
}

function makeSafeStorageCodec (safeStorage, { asyncTimeoutMs = DEFAULT_ASYNC_TIMEOUT_MS } = {}) {
  const timeout = Number.isFinite(asyncTimeoutMs) && asyncTimeoutMs > 0 ? asyncTimeoutMs : DEFAULT_ASYNC_TIMEOUT_MS

  async function encrypt (text) {
    try {
      if (typeof safeStorage.isAsyncEncryptionAvailable === 'function' &&
          await withTimeout(safeStorage.isAsyncEncryptionAvailable(), timeout, 'async encryption availability timed out') &&
          typeof safeStorage.encryptStringAsync === 'function') {
        const out = await withTimeout(safeStorage.encryptStringAsync(text), timeout, 'async encrypt timed out')
        return Buffer.concat([MAGIC, asBuffer(out)])
      }
    } catch (err) {
      console.error('[peartalk] async encrypt failed, trying sync:', err)
    }
    if (typeof safeStorage.encryptString === 'function' &&
        (typeof safeStorage.isEncryptionAvailable !== 'function' || safeStorage.isEncryptionAvailable())) {
      return Buffer.concat([MAGIC, asBuffer(safeStorage.encryptString(text))])
    }
    return Buffer.from(text, 'utf8')
  }

  async function decrypt (buf) {
    if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf)
    if (buf.length < MAGIC.length || !buf.subarray(0, MAGIC.length).equals(MAGIC)) {
      return buf.toString('utf8')
    }
    const payload = buf.subarray(MAGIC.length)
    let asyncErr = null
    try {
      if (typeof safeStorage.decryptStringAsync === 'function') {
        const out = await withTimeout(safeStorage.decryptStringAsync(payload), timeout, 'async decrypt timed out')
        const text = payloadOf(out)
        if (typeof text === 'string') return text
        asyncErr = new Error('async decrypt returned no string')
      }
    } catch (err) {
      asyncErr = err
      console.error('[peartalk] async decrypt failed, trying sync:', err)
    }
    if (typeof safeStorage.decryptString === 'function') {
      return safeStorage.decryptString(payload)
    }
    throw asyncErr || new Error('Could not decrypt the saved file')
  }

  return { encode: encrypt, decode: decrypt, MAGIC, asyncTimeoutMs: timeout }
}

module.exports = { MAGIC, DEFAULT_ASYNC_TIMEOUT_MS, makeSafeStorageCodec }
