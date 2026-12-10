#!/usr/bin/env node
'use strict'

// Start several PearUp windows from one terminal, each with its own profile.
//
//   npm run multi -- Admin User2 User3 User4
//   npm run multi -- 4
//
// Every output line is prefixed with the window's name in colour. Ctrl+C closes
// all windows. Closing one window only stops that one.

const { spawn } = require('node:child_process')
const path = require('node:path')
const { parseMultiArgs, electronArgsFor, isNoiseLine, USAGE } = require('./multi-args')

const ROOT = path.join(__dirname, '..')

let parsed
try {
  parsed = parseMultiArgs(process.argv.slice(2), ROOT)
} catch (err) {
  console.error(err.message)
  process.exit(2)
}
if (parsed.help) {
  console.log(USAGE)
  process.exit(0)
}

let electronPath
try {
  electronPath = require('electron')
} catch (err) {
  console.error('Could not find Electron. Run npm install first.')
  process.exit(1)
}

// ------------------------------------------------------------------ output
const useColor = process.stdout.isTTY && !process.env.NO_COLOR
const PALETTE = [36, 33, 35, 32, 34, 91, 93, 95, 96] // cyan, yellow, magenta, green, blue, bright variants
const tagWidth = Math.max(...parsed.instances.map((i) => i.label.length))

function tag (label, index) {
  const text = `[${label}]`.padEnd(tagWidth + 2)
  if (!useColor || index < 0) return index < 0 && useColor ? `\x1b[2m${text}\x1b[0m` : text
  return `\x1b[${PALETTE[index % PALETTE.length]}m${text}\x1b[0m`
}

function makeLineWriter (label, index) {
  const prefix = tag(label, index)
  let pending = ''
  const emit = (line, stream) => {
    if (isNoiseLine(line)) return
    stream.write(`${prefix} ${line}\n`)
  }
  return {
    write (chunk, stream = process.stdout) {
      pending += chunk.toString()
      const lines = pending.split(/\r?\n/)
      pending = lines.pop()
      for (const line of lines) emit(line, stream)
    },
    flush (stream = process.stdout) {
      if (pending) emit(pending, stream)
      pending = ''
    }
  }
}

const launcherOut = makeLineWriter('multi', -1)
function say (msg) {
  launcherOut.write(msg + '\n')
}

// ------------------------------------------------------------------ children
const children = []
let stopping = false
let exitCode = 0

function running () {
  return children.filter((c) => !c.exited)
}

parsed.instances.forEach((instance, index) => {
  const args = electronArgsFor(instance, index, {
    passThrough: parsed.passThrough,
    cascade: parsed.cascade,
    appDir: ROOT
  })
  const child = spawn(electronPath, args, {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Own process group, so Ctrl+C in the terminal reaches only this launcher,
    // which then asks every window to quit cleanly.
    detached: process.platform !== 'win32',
    env: process.env
  })
  const entry = { instance, index, child, exited: false }
  children.push(entry)

  const out = makeLineWriter(instance.label, index)
  const err = makeLineWriter(instance.label, index)
  child.stdout.on('data', (d) => out.write(d, process.stdout))
  child.stderr.on('data', (d) => err.write(d, process.stderr))

  const where = instance.storage ? instance.storage : 'default profile'
  say(`starting ${instance.label} (${where})`)

  child.on('error', (e) => {
    say(`could not start ${instance.label}: ${e.message}`)
    entry.exited = true
    exitCode = 1
    if (running().length === 0) finish()
  })
  child.on('exit', (code, signal) => {
    entry.exited = true
    out.flush(process.stdout)
    err.flush(process.stderr)
    if (stopping) {
      say(`${instance.label} closed`)
    } else {
      const how = signal ? `signal ${signal}` : `exit code ${code}`
      const left = running().length
      say(`${instance.label} closed (${how}). ${left} still running.`)
      if (code) exitCode = code
    }
    if (running().length === 0) finish()
  })
})

// ------------------------------------------------------------------ shutdown
function signalChild (entry, sig) {
  try {
    if (process.platform !== 'win32') process.kill(-entry.child.pid, sig)
    else entry.child.kill(sig)
  } catch {}
}

function stopAll (reason) {
  if (stopping) {
    // Second Ctrl+C: force it.
    say('forcing exit')
    for (const c of running()) signalChild(c, 'SIGKILL')
    return
  }
  stopping = true
  say(`${reason}: closing ${running().length} window(s)…`)
  for (const c of running()) signalChild(c, 'SIGTERM')
  // Electron quits within ~2.5 s (see before-quit in electron/main.js).
  setTimeout(() => {
    const left = running()
    if (left.length) {
      say(`${left.length} window(s) did not close in time, forcing`)
      for (const c of left) signalChild(c, 'SIGKILL')
    }
  }, 6000).unref()
  if (running().length === 0) finish()
}

let finished = false
function finish () {
  if (finished) return
  finished = true
  process.exit(stopping ? 0 : exitCode)
}

process.on('SIGINT', () => stopAll('Ctrl+C'))
process.on('SIGTERM', () => stopAll('Stopped'))
process.on('SIGHUP', () => stopAll('Terminal closed'))
