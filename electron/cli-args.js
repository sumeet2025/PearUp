'use strict'

// CLI helpers for the Electron main process (and tests). Kept in CommonJS so
// main.js can use them synchronously, before the app is ready.
const path = require('node:path')

const ALREADY_RUNNING_MESSAGE =
  'PearUp is already running with this profile. To run another copy, use npm run start:2 (or start:3, start:4).'

const IDENTITY_LOAD_FAILED_MESSAGE =
  'Could not load your saved device identity. The saved file was left unchanged. Try opening the room again. If another PearUp window is already open with this profile, close the extra window and start a second copy with npm run start:2 (or start:3, start:4).'

function flagValue (argv, name) {
  const i = argv.indexOf(name)
  return i !== -1 && i + 1 < argv.length ? argv[i + 1] : null
}

// Resolve the profile directory. `--storage <dir>` wins; a bare digit 1-9
// (what `npm start 2` passes through) means `./.instances/<n>`.
function resolveStoragePath (argv, cwd = process.cwd()) {
  const flagged = flagValue(argv, '--storage')
  if (flagged) return path.resolve(cwd, flagged)

  const taken = new Set()
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--storage' || argv[i] === '--bootstrap' || argv[i] === '--name' || argv[i] === '--window-position') taken.add(i + 1)
  }
  for (let i = 0; i < argv.length; i++) {
    if (taken.has(i)) continue
    const a = argv[i]
    if (typeof a === 'string' && /^[1-9]$/.test(a)) {
      return path.resolve(cwd, '.instances', a)
    }
  }
  return null
}

module.exports = {
  flagValue,
  resolveStoragePath,
  cleanLabel,
  resolveInstanceLabel,
  windowTitleFor,
  parseWindowPosition,
  ALREADY_RUNNING_MESSAGE,
  IDENTITY_LOAD_FAILED_MESSAGE
}

// ---------------------------------------------------------------- instance label
// A short name for this copy of PearUp, shown in the window title so you can
// tell several local windows apart. `--name <label>` (what `npm run multi`
// passes) wins. Without it, a profile under ./.instances/<x> is labelled <x>,
// so plain `npm start 3` shows "3". The default profile has no label.
const MAX_LABEL_LENGTH = 32

function cleanLabel (value) {
  if (typeof value !== 'string') return null
  // Drop control characters, squeeze spaces, cap the length.
  const s = value.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim()
  if (!s) return null
  return s.length > MAX_LABEL_LENGTH ? s.slice(0, MAX_LABEL_LENGTH) : s
}

function instancesDirName (storagePath, cwd = process.cwd()) {
  if (!storagePath) return null
  const rel = path.relative(path.resolve(cwd, '.instances'), path.resolve(storagePath))
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null
  if (rel.split(path.sep).length !== 1) return null
  return rel
}

function resolveInstanceLabel (argv, storagePath, cwd = process.cwd()) {
  const flagged = cleanLabel(flagValue(argv, '--name'))
  if (flagged) return flagged
  return cleanLabel(instancesDirName(storagePath, cwd))
}

// "PearUp — User2", or just "PearUp" when this copy has no label.
function windowTitleFor (label) {
  return label ? `PearUp — ${label}` : 'PearUp'
}

// Optional `--window-position x,y` (screen pixels), used by the multi launcher
// to cascade the windows so they do not stack exactly on top of each other.
function parseWindowPosition (value) {
  if (typeof value !== 'string') return null
  const m = /^\s*(-?\d+)\s*,\s*(-?\d+)\s*$/.exec(value)
  if (!m) return null
  return { x: Number(m[1]), y: Number(m[2]) }
}
