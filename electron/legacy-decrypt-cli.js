'use strict'

// Short-lived helper process: start under the old app name (PearTalk) so
// macOS Keychain and Linux libsecret/kwallet can open files that were
// encrypted before the rename to PearUp. Prints one JSON object to stdout
// and exits. Uses a temporary userData so it does not touch the real profile.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { LEGACY_PRODUCT_NAME } = require('./migrate-profile')
const { makeSafeStorageCodec } = require('./safe-storage-codec')

function isLegacyDecryptArgv (argv) {
  return argv.includes('--pearup-legacy-decrypt') || process.env.PEARUP_LEGACY_DECRYPT === '1'
}

function legacyFilesFromArgv (argv) {
  const out = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--legacy-file' && i + 1 < argv.length) {
      out.push(argv[++i])
    }
  }
  return out
}

function runLegacyDecrypt ({
  app,
  safeStorage,
  argv = process.argv,
  makeCodec = makeSafeStorageCodec,
  mkdirTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pearup-legacy-decrypt-')),
  write = (s) => process.stdout.write(s),
  exit = (code) => app.exit(code)
} = {}) {
  // Must run before app.whenReady(): Chromium binds the Keychain / libsecret
  // identity at PostCreateMainMessageLoop from the current app name.
  app.setName(LEGACY_PRODUCT_NAME)
  const dir = mkdirTmp()
  app.setPath('userData', dir)

  const done = (code) => {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    exit(code)
  }

  app.whenReady().then(async () => {
    try {
      const codec = makeCodec(safeStorage)
      const files = {}
      for (const file of legacyFilesFromArgv(argv)) {
        files[file] = await codec.decode(fs.readFileSync(file))
      }
      write(JSON.stringify({ ok: true, files }) + '\n')
      done(0)
    } catch (err) {
      write(JSON.stringify({ ok: false, error: String((err && err.message) || err) }) + '\n')
      done(1)
    }
  }).catch((err) => {
    write(JSON.stringify({ ok: false, error: String((err && err.message) || err) }) + '\n')
    done(1)
  })
}

module.exports = { isLegacyDecryptArgv, legacyFilesFromArgv, runLegacyDecrypt }
