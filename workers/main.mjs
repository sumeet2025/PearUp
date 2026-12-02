/*
 * PearUp — main P2P worker. Runs inside the embedded Bare runtime
 * (spawned by electron/main.js via pear.run; IPC over Bare.IPC as NDJSON).
 *
 * This file is only the IPC shell. All networking and protocol logic lives
 * in lib/room.mjs so it can also be exercised from Node tests.
 *
 * argv: [storagePath, bootstrap?]  bootstrap = "host:port[,host:port]" to use
 * a private/local HyperDHT instead of the public bootstrap nodes (dev/test).
 */

import { createRoomManager } from '../lib/room-manager.mjs'

const ipc = Bare.IPC
const storagePath = Bare.argv[2] || null // reserved (future Corestore persistence)
const bootstrapArg = Bare.argv[3] || ''

const swarmOptions = {}
if (bootstrapArg) {
  swarmOptions.bootstrap = bootstrapArg.split(',').filter(Boolean).map((hp) => {
    const i = hp.lastIndexOf(':')
    return { host: hp.slice(0, i), port: Number(hp.slice(i + 1)) }
  })
}

function emit (ev, data = {}) {
  try {
    ipc.write(JSON.stringify({ ev, ...data }) + '\n')
  } catch {}
}

function toastError (prefix, err) {
  emit('toast', { text: prefix + (err && err.message || err), level: 'error' })
}

// the device identity arrives from the Electron main process (set-identity)
const room = createRoomManager({ emit, swarmOptions, waitForIdentity: true })

let ibuf = ''
ipc.on('data', (chunk) => {
  ibuf += chunk.toString()
  let i
  while ((i = ibuf.indexOf('\n')) !== -1) {
    const line = ibuf.slice(0, i)
    ibuf = ibuf.slice(i + 1)
    if (!line.trim()) continue
    let cmd
    try {
      cmd = JSON.parse(line)
    } catch {
      continue
    }
    // commands may be async (join/leave): catch sync throws AND rejections so
    // failures reach the UI instead of aborting the worker.
    Promise.resolve()
      .then(() => room.command(cmd))
      .catch((err) => toastError('Error: ', err))
  }
})

// If the parent (Electron) goes away without a clean shutdown, our IPC pipe
// ends. Leave the swarm and exit instead of lingering as an orphan process.
let exiting = false
function shutdown () {
  if (exiting) return
  exiting = true
  const timer = setTimeout(() => Bare.exit(0), 2000)
  room.destroy().catch(() => {}).finally(() => {
    clearTimeout(timer)
    Bare.exit(0)
  })
}
ipc.on('end', shutdown)
ipc.on('close', shutdown)
ipc.on('error', shutdown)

// Last-resort safety net: report instead of letting Bare abort the worker.
Bare.on('unhandledRejection', (err) => toastError('Unexpected error: ', err))
Bare.on('uncaughtException', (err) => toastError('Unexpected error: ', err))

emit('worker-ready', { storage: storagePath })
