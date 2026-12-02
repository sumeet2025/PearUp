import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const author = JSON.parse(readFileSync(path.join(root, 'lib', 'author.json'), 'utf8'))

// Copied verbatim from https://github.com/sumeet2025/tvframe
// app/src/main/res/values/strings.xml (main). Do not invent or "correct" these.
const TVFRAME = {
  npub: 'npub19dfd7w8zxfdfywqmqxpt92wq6tx4p0mvfqv6yuyg0cv9d7duj4uskuccks',
  primalUrl: 'https://primal.net/s',
  primalDisplay: 'primal.net/s',
  lightning: 's@primal.net'
}

test('author identity matches TVFrame About strings', () => {
  assert.equal(author.npub, TVFRAME.npub)
  assert.equal(author.primalUrl, TVFRAME.primalUrl)
  assert.equal(author.primalDisplay, TVFRAME.primalDisplay)
  assert.equal(author.lightning, TVFRAME.lightning)
  assert.equal(author.name, 'Sumeet')
  assert.equal(author.githubUrl, 'https://github.com/sumeet2025')
})

test('QR payloads match TVFrame (Primal URL and lightning:address)', () => {
  assert.equal(author.primalUrl, 'https://primal.net/s')
  assert.equal('lightning:' + author.lightning, 'lightning:s@primal.net')
})
