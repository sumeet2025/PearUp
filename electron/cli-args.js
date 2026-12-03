'use strict'

// CLI helpers for the Electron main process (and tests). Kept in CommonJS so
// main.js can use them synchronously, before the app is ready.
const path = require('node:path')

const ALREADY_RUNNING_MESSAGE =
  'PearUp is already running with this profile. To run another copy, use npm run start:2 (or start:3, start:4).'

const IDENTITY_FALLBACK_MESSAGE =
  'Could not load your saved device identity, so this window is using a temporary one. Blocks and bans may not stick after a restart. If another PearUp window is already open with this profile, close the extra window and start a second copy with npm run start:2 (or start:3, start:4).'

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
    if (argv[i] === '--storage' || argv[i] === '--bootstrap') taken.add(i + 1)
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

module.exports = { flagValue, resolveStoragePath, ALREADY_RUNNING_MESSAGE, IDENTITY_FALLBACK_MESSAGE }
