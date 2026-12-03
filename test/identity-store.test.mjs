import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadOrCreateIdentity } from '../lib/identity-store.mjs'

function tmpFile (name = 'identity.json') {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pearup-id-')), name)
}

function delay (ms) {
  return new Promise((r) => setTimeout(r, ms))
}

test('a slow async codec still returns the saved seed and does not write a new one', { timeout: 15000 }, async () => {
  const file = tmpFile()
  const first = await loadOrCreateIdentity({ file })
  const raw = fs.readFileSync(file)
  const slow = {
    encode: async (text) => {
      await delay(80)
      return Buffer.from(text, 'utf8')
    },
    decode: async (buf) => {
      await delay(80)
      return buf.toString('utf8')
    }
  }
  // The 0.3.3/0.3.4 bug: taking `.seed` on the Promise (forgetting await)
  // is always undefined, even after a slow codec finishes.
  const pending = loadOrCreateIdentity({ file, codec: slow })
  assert.equal(pending.seed, undefined)
  const again = await pending
  assert.equal(again.seed, first.seed)
  assert.equal(again.id, first.id)
  assert.deepEqual(fs.readFileSync(file), raw, 'the saved file is not rewritten')
})

test('a failed read of an existing identity file leaves the file unchanged and does not mint a new key', async () => {
  const file = tmpFile()
  const first = await loadOrCreateIdentity({ file })
  const raw = fs.readFileSync(file)
  const broken = {
    encode: async (text) => Buffer.from(text, 'utf8'),
    decode: async () => { throw new Error('decrypt failed') }
  }
  await assert.rejects(
    () => loadOrCreateIdentity({ file, codec: broken }),
    /Could not read the saved device identity/
  )
  assert.deepEqual(fs.readFileSync(file), raw)
  assert.equal((await loadOrCreateIdentity({ file })).seed, first.seed)
  assert.ok(!fs.existsSync(file + '.bad'))
})
