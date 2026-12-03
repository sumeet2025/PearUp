import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createRoomManager } from '../lib/room-manager.mjs'
import { newInvite } from './helpers.mjs'

const { flagValue, resolveStoragePath, ALREADY_RUNNING_MESSAGE } = createRequire(import.meta.url)('../electron/cli-args.js')

const cwd = '/tmp/pearup-cwd'

test('resolveStoragePath: --storage wins, a bare digit is ./instances/N, flags are not mistaken for a profile', () => {
  assert.equal(resolveStoragePath(['.', '--no-updates'], cwd), null)
  assert.equal(
    resolveStoragePath(['.', '--no-updates', '--storage', './.instances/2'], cwd),
    path.resolve(cwd, '.instances/2')
  )
  // what `npm start 2` actually passes through
  assert.equal(
    resolveStoragePath(['.', '--no-updates', '2'], cwd),
    path.resolve(cwd, '.instances/2')
  )
  assert.equal(
    resolveStoragePath(['.', '3', '--no-updates'], cwd),
    path.resolve(cwd, '.instances/3')
  )
  // a digit that is the value of --bootstrap or --storage is not a profile
  assert.equal(
    resolveStoragePath(['.', '--bootstrap', '2'], cwd),
    null
  )
  assert.equal(
    resolveStoragePath(['.', '--storage', '/abs/profile', '2'], cwd),
    path.resolve(cwd, '/abs/profile')
  )
  assert.equal(resolveStoragePath(['.', '12'], cwd), null, 'only a single digit 1-9 is accepted')
  assert.equal(flagValue(['--bootstrap', '127.0.0.1:49736'], '--bootstrap'), '127.0.0.1:49736')
})

test('the already-running message tells the user how to start a second copy', () => {
  assert.match(ALREADY_RUNNING_MESSAGE, /already running with this profile/)
  assert.match(ALREADY_RUNNING_MESSAGE, /npm run start:2/)
})

test('a missing device identity is explained clearly and does not block joining', { timeout: 20000 }, async (t) => {
  const events = []
  const mgr = createRoomManager({
    emit: (ev, d = {}) => events.push({ ev, ...d }),
    waitForIdentity: true,
    identityWaitMs: 40,
    testHooks: true,
    flushTimeout: 1000
  })
  t.after(() => mgr.destroy())
  await mgr.command({ cmd: 'join', invite: newInvite(), nick: 'Ada' })
  const toast = events.find((e) => e.ev === 'toast' && /temporary one/.test(e.text))
  assert.ok(toast, 'a helpful fallback toast is shown')
  assert.match(toast.text, /npm run start:2/)
  assert.ok(events.some((e) => e.ev === 'room-opened'), 'joining still works on a temporary identity')
})

test('an identity-load error from the app is applied immediately, without waiting for the timeout', { timeout: 10000 }, async (t) => {
  const events = []
  const mgr = createRoomManager({
    emit: (ev, d = {}) => events.push({ ev, ...d }),
    waitForIdentity: true,
    identityWaitMs: 8000,
    testHooks: true,
    flushTimeout: 1000
  })
  t.after(() => mgr.destroy())
  await mgr.command({ cmd: 'set-identity', error: 'EACCES' })
  const toast = events.find((e) => e.ev === 'toast' && /temporary one/.test(e.text))
  assert.ok(toast)
  assert.match(toast.text, /EACCES/)
  const t0 = Date.now()
  await mgr.command({ cmd: 'join', invite: newInvite(), nick: 'Ada' })
  assert.ok(Date.now() - t0 < 2000, 'join does not wait for the identity timeout')
})
