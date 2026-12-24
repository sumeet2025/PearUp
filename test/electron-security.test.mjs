import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const mainSrc = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8')
const preloadSrc = readFileSync(new URL('../electron/preload.js', import.meta.url), 'utf8')

test('BrowserWindow enables sandbox, contextIsolation and disables nodeIntegration', () => {
  assert.match(mainSrc, /contextIsolation:\s*true/)
  assert.match(mainSrc, /nodeIntegration:\s*false/)
  assert.match(mainSrc, /sandbox:\s*true/)
  assert.doesNotMatch(mainSrc, /sandbox:\s*false/)
})

test('preload uses only sandbox-safe Electron APIs', () => {
  const requires = [...preloadSrc.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1])
  assert.deepEqual(requires, ['electron'])
})

test('navigation is restricted and unused permissions are dropped', () => {
  assert.match(mainSrc, /setWindowOpenHandler\(\(\)\s*=>\s*\(\{\s*action:\s*'deny'\s*\}\)\)/)
  assert.match(mainSrc, /on\(\s*'will-navigate'/)
  assert.match(mainSrc, /isOwnRenderer\(wc\)/)
  assert.doesNotMatch(mainSrc, /mediaKeySystem/)
  assert.doesNotMatch(mainSrc, /display-capture/)
})
