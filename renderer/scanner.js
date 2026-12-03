// Camera lifecycle for the QR scanner.
//
// On Windows a camera can be opened by one app at a time, so a scanner that
// forgets to release it makes the next video call fail with "Could not start
// video source". Every way out of scanning (found a code, Cancel, Esc, an
// error, closing while the camera is still starting) must stop every track.
// Kept free of DOM globals so tests can drive it with a mocked getUserMedia.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.PearScanner = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  function stopStream (stream) {
    if (!stream) return
    try {
      for (const t of stream.getTracks()) { try { t.stop() } catch {} }
    } catch {}
  }

  function createScanner (deps) {
    const { getUserMedia, video, requestFrame, cancelFrame, readFrame, onFound, onStatus } = deps
    let stream = null
    let token = 0 // bumped on every start/stop so a late getUserMedia result can be discarded
    let raf = 0

    function release () {
      if (cancelFrame && raf) cancelFrame(raf)
      raf = 0
      stopStream(stream)
      stream = null
      if (video) {
        try { video.pause && video.pause() } catch {}
        try { video.srcObject = null } catch {}
      }
    }

    async function start () {
      release()
      const mine = ++token
      let s
      try {
        s = await getUserMedia({ video: { facingMode: 'environment' }, audio: false })
      } catch (err) {
        if (mine === token && onStatus) onStatus('Camera unavailable: ' + (err && err.message) + ' — try “open a QR image” instead.')
        return false
      }
      if (mine !== token) { // closed (or restarted) while the camera was starting
        stopStream(s)
        return false
      }
      stream = s
      try {
        video.srcObject = s
        if (video.play) await video.play()
      } catch {}
      if (mine !== token) { release(); return false }
      if (onStatus) onStatus('Point the camera at the QR code…')
      const tick = () => {
        raf = 0
        if (mine !== token || !stream) return
        let text = null
        try { text = readFrame ? readFrame() : null } catch { text = null }
        if (text && /^pearup:/i.test(text)) {
          stop() // release the camera before anyone else (a call) wants it
          if (onFound) onFound(text)
          return
        }
        if (text && onStatus) onStatus('That QR code is not a PearUp invite.')
        raf = requestFrame(tick)
      }
      raf = requestFrame(tick)
      return true
    }

    function stop () {
      token++
      release()
    }

    return { start, stop, get active () { return !!stream }, get starting () { return false } }
  }

  return { createScanner, stopStream }
})
