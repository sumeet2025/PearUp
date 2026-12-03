'use strict'

// electron-builder afterPack hook.
//  * Makes sure the Bare executable shipped by bare-sidecar is executable
//    (pear-runtime spawns it directly).
//  * macOS: ad-hoc sign the bundle ("-"), not a Developer ID. Apple Silicon
//    refuses to run code with no signature at all, and editing the app's
//    Info.plist invalidates Electron's own ad-hoc seal. This is NOT notarization:
//    Gatekeeper still shows its "unidentified developer" prompt on first run.
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

function walk (dir, fn) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, fn)
    else fn(p)
  }
}

exports.default = async function afterPack (context) {
  const { electronPlatformName, appOutDir, packager } = context
  const resources = electronPlatformName === 'darwin'
    ? path.join(appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(appOutDir, 'resources')
  const app = path.join(resources, 'app')
  const sidecar = path.join(app, 'node_modules', 'bare-sidecar', 'prebuilds')

  if (!fs.existsSync(sidecar)) throw new Error('bare-sidecar prebuilds missing from the package: ' + sidecar)
  let bare = 0
  walk(sidecar, (p) => {
    if (/[\\/]bare(\.exe)?$/.test(p)) { fs.chmodSync(p, 0o755); bare++ }
  })
  if (!bare) throw new Error('no bare executable in ' + sidecar)
  for (const f of ['workers/main.mjs', 'lib/room.mjs', 'renderer/index.html']) {
    if (!fs.existsSync(path.join(app, f))) throw new Error('missing from package: ' + f)
  }

  if (electronPlatformName === 'darwin') {
    const appPath = path.join(appOutDir, `${packager.appInfo.productFilename}.app`)
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' })
    console.log('  • ad-hoc signed', appPath)
  }
}
