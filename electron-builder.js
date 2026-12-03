'use strict'

// Release builds (see .github/workflows/release.yml). Everything is UNSIGNED:
// no Windows certificate, no Apple Developer ID, no notarization.

const common = [
  'package.json',
  'LICENSE',
  'electron/**',
  'lib/**',
  'renderer/**',
  'workers/**',
  // Production node_modules are added automatically. Drop what is never used at runtime.
  '!**/node_modules/*/{test,tests,__tests__,example,examples,docs,.github}/**',
  '!**/node_modules/**/*.{md,markdown,map,ts,mts,cts}',
  '!**/node_modules/**/{binding.gyp,CMakeLists.txt}',
  // Mobile prebuilds are never used on desktop.
  '!**/node_modules/**/prebuilds/{android,ios,ios-simulator}-*/**'
]

// A platform-level `files` replaces the top-level one, so each repeats `common`.
const only = (...exclude) => [...common, ...exclude.map((p) => `!**/node_modules/**/prebuilds/${p}/**`)]

module.exports = {
  appId: 'io.github.sumeet2025.peartalk',
  productName: 'PearTalk',
  copyright: 'Copyright (c) Sumeet (sumeet2025), Apache-2.0',
  artifactName: '${productName}-${version}-${os}-${arch}.${ext}',
  npmRebuild: false, // every native addon ships as a prebuild; nothing to compile
  nodeGypRebuild: false,
  buildDependenciesFromSource: false,
  // Releases are published by .github/workflows/release.yml, not by electron-builder.
  // Without this, a v* tag makes electron-builder try to publish and fail (no GH_TOKEN).
  publish: 'never',

  // The Bare worker (workers/main.mjs) is started as a separate process by
  // bare-sidecar, so it, lib/ and its node_modules must be real files on disk,
  // not inside an app.asar archive. The bare executable also has to be spawnable.
  asar: false,

  directories: { output: 'dist' },
  files: common,
  afterPack: 'scripts/after-pack.cjs',

  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
    files: only('{darwin,linux}-*', 'win32-arm64')
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    artifactName: '${productName}-Setup-${version}-${os}-${arch}.${ext}'
  },

  linux: {
    target: [{ target: 'AppImage', arch: ['x64'] }, { target: 'deb', arch: ['x64'] }],
    category: 'Network',
    maintainer: 'Sumeet <sumeet2025@users.noreply.github.com>',
    synopsis: 'P2P rooms with chat, calls and chess. No server.',
    files: only('{darwin,win32}-*', 'linux-arm64')
  },
  appImage: { artifactName: '${productName}-${version}-${os}-${arch}.${ext}' },
  deb: { artifactName: '${productName}-${version}-${os}-${arch}.${ext}' },

  mac: {
    // arm64 (Apple Silicon) and x64 (Intel) as separate files, not a universal binary.
    target: [{ target: 'dmg', arch: ['arm64', 'x64'] }, { target: 'zip', arch: ['arm64', 'x64'] }],
    category: 'public.app-category.social-networking',
    identity: null, // do not look for a signing identity (after-pack.cjs ad-hoc signs instead)
    notarize: false,
    hardenedRuntime: false,
    gatekeeperAssess: false,
    files: only('{linux,win32}-*')
  },
  dmg: { sign: false }
}
