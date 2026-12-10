import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

// The renderer has no DOM test library, so these check the wiring in the source:
// the header Invite button is the one place to make invites.
const read = (f) => fs.readFileSync(new URL('../renderer/' + f, import.meta.url), 'utf8')
const html = read('index.html')
const app = read('app.js')
const tree = read('tree-ui.js')

test('the Invite tree tab has no New Invite menu any more', () => {
  assert.ok(!/tv-new/.test(html) && !/New Invite/.test(html))
  assert.ok(!/tv-new|tv-menu|tv-group/.test(tree), 'no menu code in tree-ui.js')
  assert.ok(!/tv-new|tv-menu/.test(read('style.css')))
  assert.match(tree, /Use Invite at the top to make one/, 'the empty Invites tab points at the Invite button')
})

test('the Invite button opens the one dialog; the room name never makes an invite', () => {
  assert.match(app, /\$\('btn-invite'\)\.onclick = \(\) => openInvite\(\)/)
  const chip = /\$\('room-chip'\)\.onclick = (.*)\n/.exec(app)
  assert.ok(chip, 'the room name has a handler')
  assert.ok(!/openInvite|createTreeInvite|invite-create/.test(chip[1]), 'it does not open or make invites')
  assert.match(chip[1], /switchTab\('tree'\)/)
})

test('the dialog offers a personal invite, and a group link only to the owner and admins', () => {
  for (const id of ['inv-type-personal', 'inv-type-group', 'tree-ttl', 'tree-invite-6', 'tree-invite-12', 'group-limit', 'group-ttl', 'group-invite-6', 'group-invite-12', 'invite-another']) {
    assert.match(html, new RegExp(`id="${id}"`), id)
  }
  // the group tab starts hidden and is only shown for owner / admin
  assert.match(html, /id="inv-type-group"[^>]*class="[^"]*hidden/)
  assert.match(app, /classList\.toggle\('hidden', !staff\)[^\n]*group links: owner and admins only/)
  // each group choice reaches the worker as a group limit; personal ones do not
  assert.match(app, /createTreeInvite\(mode, Number\(\$\('group-ttl'\)\.value\), Number\(\$\('group-limit'\)\.value\), \$\('group-name'\)\.value\)/)
  assert.match(app, /createTreeInvite\(mode, Number\(\$\('tree-ttl'\)\.value\)\)/)
  for (const v of ['5', '10', '25', '50', '0']) assert.match(html, new RegExp(`<option value="${v}"`))
  for (const ms of ['86400000', '604800000', '2592000000']) assert.match(html, new RegExp(`id="group-ttl"[\\s\\S]*?value="${ms}"`))
})

test('games live only in the Games tab, not in the sidebar', () => {
  assert.ok(!/btn-chess|btn-game/.test(html) && !/btn-chess|btn-game/.test(app), 'no sidebar game buttons')
  assert.ok(!/>Games<\/div>/.test(html), 'no Games section in the sidebar')
  assert.match(html, /id="game-panel"/)
  assert.match(html, /id="gtab-chess"/)
  assert.match(html, /id="gtab-quiz"/)
  assert.match(app, /chessButton\('Play chess', \(\) => send\(\{ cmd: 'chess-invite'/)
  assert.match(app, /btn\.textContent = 'Start Blitz Quiz'[\s\S]{0,120}send\(\{ cmd: 'game-start' \}\)/)
  // a quiz that starts anywhere shows the quiz view
  assert.match(app, /switchTab\('game'\)\n\s+switchGameTab\('quiz'\)/)
})
