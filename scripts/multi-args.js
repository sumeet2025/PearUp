'use strict'

// Argument handling for `npm run multi` (scripts/multi.js). Plain Node, no deps,
// and no Electron, so it can be unit-tested.
const path = require('node:path')

// Same limit as the bare digit in `npm start N` (electron/cli-args.js: 1-9).
const MAX_NUMBERED = 9

const USAGE = `Usage:
  npm run multi -- Admin User2 User3 User4   one window per name
  npm run multi -- 4                         4 windows: 1 (default profile), 2, 3, 4

Options:
  --no-cascade     do not offset the window positions
  --help           show this help

Anything else after the names (for example --bootstrap 127.0.0.1:49736)
is passed on to every PearUp window.`

// Folder name for a label inside ./.instances. Letters, digits, dot, dash and
// underscore stay; anything else becomes "_". Case is kept.
function storageFolderFor (label) {
  let s = String(label).trim().replace(/[^\p{L}\p{N}._-]+/gu, '_')
  s = s.replace(/^\.+/, '') // no hidden or "." / ".." folders
  return s || 'instance'
}

// Turn the command line into a list of instances.
//   count mode: a single number N  -> labels "1".."N"
//   named mode: one or more names  -> one instance per name
// Storage:
//   "1" in count mode -> the default profile (same as plain `npm start`)
//   a single digit 2-9 -> ./.instances/<n>   (same as `npm start <n>`)
//   any other name     -> ./.instances/<folder from the name>
function parseMultiArgs (args, cwd = process.cwd()) {
  const names = []
  const passThrough = []
  let cascade = true
  let help = false

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--help' || a === '-h') { help = true; continue }
    if (a === '--no-cascade') { cascade = false; continue }
    if (a === '--') { passThrough.push(...args.slice(i + 1)); break }
    if (a.startsWith('-')) {
      passThrough.push(a)
      // keep the value of flags that take one
      if ((a === '--bootstrap' || a === '--storage' || a === '--name') && i + 1 < args.length) {
        passThrough.push(args[++i])
      }
      continue
    }
    names.push(a)
  }

  if (help) return { help: true, instances: [], passThrough, cascade }

  if (passThrough.includes('--storage')) {
    throw new Error('--storage cannot be used with npm run multi; each window gets its storage from its name.')
  }

  let labels
  let countMode = false
  if (names.length === 1 && /^\d+$/.test(names[0])) {
    const n = Number(names[0])
    if (n < 1 || n > MAX_NUMBERED) {
      throw new Error(`Pick a number from 1 to ${MAX_NUMBERED} (got ${names[0]}), or give names instead.`)
    }
    countMode = true
    labels = Array.from({ length: n }, (_, k) => String(k + 1))
  } else {
    labels = names
  }
  if (labels.length === 0) throw new Error('Give some names, or a number of windows.\n\n' + USAGE)

  const seen = new Map()
  const instances = labels.map((label) => {
    const useDefault = countMode && label === '1'
    const storage = useDefault
      ? null
      : (/^[1-9]$/.test(label) ? path.join('.instances', label) : path.join('.instances', storageFolderFor(label)))
    // macOS and Windows treat folder names case-insensitively, so compare that way.
    const key = storage === null ? '<default>' : path.resolve(cwd, storage).toLowerCase()
    if (seen.has(key)) {
      const other = seen.get(key)
      throw new Error(label === other.label
        ? `"${label}" is listed twice. Use each name once.`
        : `"${label}" and "${other.label}" would use the same storage (${other.storage || 'default profile'}). Use different names.`)
    }
    seen.set(key, { label, storage })
    return { label, storage }
  })

  return { help: false, instances, passThrough, cascade, countMode }
}

// Cascade the windows: each one 40 px right and 40 px down from the last.
function windowPositionFor (index, step = 40, origin = 40) {
  return { x: origin + index * step, y: origin + index * step }
}

// The Electron command line for one instance.
function electronArgsFor (instance, index, { passThrough = [], cascade = true, appDir = '.' } = {}) {
  const args = [appDir, '--no-updates', '--name', instance.label]
  if (instance.storage) args.push('--storage', instance.storage)
  if (cascade) {
    const p = windowPositionFor(index)
    args.push('--window-position', `${p.x},${p.y}`)
  }
  return args.concat(passThrough)
}

// Noise from Chromium/Electron on macOS that clutters the combined log.
const NOISE = [
  /Window move completed without beginning/,
  /^\[\d+:\d+:\d{4}\/\d+\.\d+:\d+:[^\]]*\]\s*$/ // a log prefix left alone on its line
]

function isNoiseLine (line) {
  return NOISE.some((re) => re.test(line))
}

module.exports = {
  parseMultiArgs,
  storageFolderFor,
  windowPositionFor,
  electronArgsFor,
  isNoiseLine,
  USAGE,
  MAX_NUMBERED
}
