import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import PearRuntime from 'pear-runtime'

// Sealed reports use libsodium's sealed box and the ed25519 -> x25519 key
// conversion; check they behave the same in the Bare runtime the app really uses.
test('sealed reports work in the Bare runtime: the judge reads it, the reported member does not', { timeout: 60000 }, async () => {
  const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bare-report-entry.mjs')
  const w = PearRuntime.run(entry, [])
  let out = ''
  let err = ''
  w.on('data', (d) => { out += d })
  w.stderr.on('data', (d) => { err += d })
  const end = Date.now() + 40000
  while (!out.includes('\n') && Date.now() < end) await new Promise((r) => setTimeout(r, 100))
  try { w.destroy && w.destroy() } catch {}
  assert.ok(out.includes('\n'), 'the worker answered. stderr: ' + err)
  assert.deepEqual(JSON.parse(out.split('\n')[0]), { owner: 1, target: 0, boxes: 2, points: 95 })
})
