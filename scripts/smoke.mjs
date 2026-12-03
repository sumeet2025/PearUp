// Packaging smoke test: launch a built PearUp and check the embedded Bare worker starts.
//   node scripts/smoke.mjs <path-to-executable> [extra args...]
// The app exits by itself once the worker reports `worker-ready` (PEARUP_SMOKE=1; PEARTALK_SMOKE is also accepted);
// that only happens after the worker has loaded hyperswarm, sodium and the other native addons.
// On Linux run it under xvfb-run, and pass --no-sandbox (CI runners have no setuid sandbox).
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const [exe, ...extra] = process.argv.slice(2)
if (!exe) {
  console.error('usage: node scripts/smoke.mjs <executable> [args...]')
  process.exit(2)
}

const storage = mkdtempSync(join(tmpdir(), 'pearup-smoke-'))
const timeoutMs = Number(process.env.SMOKE_TIMEOUT_MS || 90000)
const child = spawn(exe, [...extra, '--storage', storage], {
  env: { ...process.env, PEARUP_SMOKE: '1', PEARTALK_SMOKE: '1' },
  stdio: ['ignore', 'pipe', 'pipe']
})

let out = ''
const onData = (d) => { out += d; process.stdout.write(d) }
child.stdout.on('data', onData)
child.stderr.on('data', onData)

const timer = setTimeout(() => {
  console.error(`\nsmoke: FAIL — no worker-ready within ${timeoutMs / 1000}s`)
  child.kill('SIGKILL')
}, timeoutMs)

child.on('exit', (code, signal) => {
  clearTimeout(timer)
  try { rmSync(storage, { recursive: true, force: true }) } catch {}
  if (out.includes('[smoke] worker-ready')) {
    console.log('\nsmoke: OK — app started and the Bare worker reported ready')
    process.exit(0)
  }
  console.error(`\nsmoke: FAIL — app exited (code=${code} signal=${signal}) before the worker was ready`)
  process.exit(1)
})
