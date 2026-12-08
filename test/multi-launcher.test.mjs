import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { resolveStoragePath, resolveInstanceLabel, windowTitleFor, parseWindowPosition } = require('../electron/cli-args.js')
const { parseMultiArgs, storageFolderFor, electronArgsFor, isNoiseLine } = require('../scripts/multi-args.js')

const cwd = '/tmp/pearup-cwd'

test('instance label: --name wins, else the .instances/<x> folder, else none', () => {
  assert.equal(resolveInstanceLabel(['.', '--no-updates'], null, cwd), null)
  // plain `npm start 3`
  const s3 = resolveStoragePath(['.', '--no-updates', '3'], cwd)
  assert.equal(resolveInstanceLabel(['.', '--no-updates', '3'], s3, cwd), '3')
  // launcher: default profile labelled "1"
  assert.equal(resolveInstanceLabel(['.', '--no-updates', '--name', '1'], null, cwd), '1')
  assert.equal(resolveInstanceLabel(['.', '--storage', '.instances/Admin', '--name', 'Admin'], path.join(cwd, '.instances/Admin'), cwd), 'Admin')
  // a --name value that is a digit is not taken as a profile
  assert.equal(resolveStoragePath(['.', '--no-updates', '--name', '5'], cwd), null)
  // storage somewhere else: no label
  assert.equal(resolveInstanceLabel(['.'], '/somewhere/else', cwd), null)
  assert.equal(windowTitleFor('User2'), 'PearUp — User2')
  assert.equal(windowTitleFor(null), 'PearUp')
})

test('window position parsing', () => {
  assert.deepEqual(parseWindowPosition('80,120'), { x: 80, y: 120 })
  assert.deepEqual(parseWindowPosition('-10, 5'), { x: -10, y: 5 })
  assert.equal(parseWindowPosition('abc'), null)
  assert.equal(parseWindowPosition(null), null)
})

test('multi: names each get .instances/<name>', () => {
  const r = parseMultiArgs(['Admin', 'User2', 'User3', 'User4'], cwd)
  assert.deepEqual(r.instances, [
    { label: 'Admin', storage: path.join('.instances', 'Admin') },
    { label: 'User2', storage: path.join('.instances', 'User2') },
    { label: 'User3', storage: path.join('.instances', 'User3') },
    { label: 'User4', storage: path.join('.instances', 'User4') }
  ])
})

test('multi: a count reuses the numbered profiles, 1 = default profile', () => {
  const r = parseMultiArgs(['3'], cwd)
  assert.deepEqual(r.instances, [
    { label: '1', storage: null },
    { label: '2', storage: path.join('.instances', '2') },
    { label: '3', storage: path.join('.instances', '3') }
  ])
  // storage of "2" is exactly what `npm start 2` uses
  assert.equal(
    path.resolve(cwd, r.instances[1].storage),
    resolveStoragePath(['.', '--no-updates', '2'], cwd)
  )
  assert.throws(() => parseMultiArgs(['12'], cwd), /1 to 9/)
})

test('multi: duplicates, pass-through flags, folder names', () => {
  assert.throws(() => parseMultiArgs(['Admin', 'admin'], cwd), /same storage/)
  assert.throws(() => parseMultiArgs(['A', 'A'], cwd), /twice/)
  assert.throws(() => parseMultiArgs([], cwd), /Give some names/)
  assert.throws(() => parseMultiArgs(['A', '--storage', 'x'], cwd), /--storage cannot/)
  const r = parseMultiArgs(['2', '--bootstrap', '127.0.0.1:49736'], cwd)
  assert.deepEqual(r.passThrough, ['--bootstrap', '127.0.0.1:49736'])
  assert.equal(storageFolderFor('User 2.1'), 'User_2.1')
  assert.equal(storageFolderFor('a/b'), 'a_b')
  assert.equal(storageFolderFor('..'), 'instance')
})

test('multi: electron arguments per instance', () => {
  const r = parseMultiArgs(['3', '--bootstrap', 'h:1'], cwd)
  assert.deepEqual(
    electronArgsFor(r.instances[0], 0, { passThrough: r.passThrough }),
    ['.', '--no-updates', '--name', '1', '--window-position', '40,40', '--bootstrap', 'h:1']
  )
  assert.deepEqual(
    electronArgsFor(r.instances[2], 2, { passThrough: r.passThrough, cascade: false }),
    ['.', '--no-updates', '--name', '3', '--storage', path.join('.instances', '3'), '--bootstrap', 'h:1']
  )
})

test('multi: filters the macOS window-move warning only', () => {
  assert.equal(isNoiseLine('[123:1208/120000.1:WARNING:ui/display/mac/cv_display_link_mac.mm:195] Window move completed without beginning'), true)
  assert.equal(isNoiseLine('[worker] connected to peer'), false)
})
