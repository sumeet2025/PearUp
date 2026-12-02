// The QR scanner must always give the camera back (Windows lets only one app
// use it), otherwise the next video call fails with "Could not start video source".
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const { createScanner } = createRequire(import.meta.url)('../renderer/scanner.js')

function fakeCamera () {
  const cam = { opened: [], resolve: null }
  cam.track = () => { const t = { stopped: false, stop () { t.stopped = true } }; return t }
  cam.makeStream = () => { const tr = cam.track(); const s = { getTracks: () => [tr], tr }; cam.opened.push(s); return s }
  cam.allStopped = () => cam.opened.every((s) => s.tr.stopped)
  return cam
}

function rig (cam, { frames = [], getUserMedia } = {}) {
  const video = { srcObject: null, play: async () => {}, pause () {} }
  const queue = []
  const found = []
  const status = []
  const sc = createScanner({
    getUserMedia: getUserMedia || (async () => cam.makeStream()),
    video,
    requestFrame: (fn) => { queue.push(fn); return queue.length },
    cancelFrame: () => {},
    readFrame: () => frames.shift() ?? null,
    onFound: (t) => found.push(t),
    onStatus: (t) => status.push(t)
  })
  const step = () => { const fn = queue.shift(); if (fn) fn() }
  return { sc, video, found, status, step }
}

test('camera is released after a code is found', async () => {
  const cam = fakeCamera()
  const { sc, video, found, step } = rig(cam, { frames: [null, 'pearup://join/a-b'] })
  assert.equal(await sc.start(), true)
  assert.equal(cam.opened.length, 1)
  assert.equal(sc.active, true)
  step(); step()
  assert.deepEqual(found, ['pearup://join/a-b'])
  assert.ok(cam.allStopped(), 'every track stopped on success')
  assert.equal(video.srcObject, null)
  assert.equal(sc.active, false)
})

test('camera is released on cancel / close / Esc', async () => {
  const cam = fakeCamera()
  const { sc } = rig(cam)
  await sc.start()
  assert.ok(!cam.allStopped())
  sc.stop()
  assert.ok(cam.allStopped())
  sc.stop() // closing twice is harmless
})

test('closing while the camera is still starting releases it when it arrives', async () => {
  const cam = fakeCamera()
  let finish
  const { sc, video } = rig(cam, { getUserMedia: () => new Promise((r) => { finish = () => r(cam.makeStream()) }) })
  const started = sc.start()
  sc.stop() // user pressed Cancel before the camera finished starting
  finish()
  assert.equal(await started, false)
  assert.equal(cam.opened.length, 1)
  assert.ok(cam.allStopped(), 'the late stream is stopped, not leaked')
  assert.equal(video.srcObject, null)
})

test('reopening the scanner never leaves the previous stream running', async () => {
  const cam = fakeCamera()
  const { sc } = rig(cam)
  await sc.start()
  await sc.start()
  assert.equal(cam.opened.length, 2)
  assert.ok(cam.opened[0].tr.stopped, 'first stream stopped when the second opened')
  sc.stop()
  assert.ok(cam.allStopped())
})

test('a camera error is reported and nothing is left open', async () => {
  const cam = fakeCamera()
  const { sc, status } = rig(cam, { getUserMedia: async () => { throw new Error('denied') } })
  assert.equal(await sc.start(), false)
  assert.match(status.at(-1), /Camera unavailable: denied/)
  assert.equal(sc.active, false)
})

test('a QR that is not a PearUp invite keeps scanning but never leaks the camera', async () => {
  const cam = fakeCamera()
  const { sc, status, step, found } = rig(cam, { frames: ['https://example.com', 'pearup://join/x-y'] })
  await sc.start()
  step()
  assert.match(status.at(-1), /not a PearUp invite/)
  assert.equal(cam.allStopped(), false)
  step()
  assert.deepEqual(found, ['pearup://join/x-y'])
  assert.ok(cam.allStopped())
})
