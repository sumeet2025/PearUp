import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

test('renderer scripts do not call window.prompt or window.confirm', () => {
  for (const file of ['renderer/app.js', 'renderer/tree-ui.js']) {
    const src = fs.readFileSync(file, 'utf8')
    assert.equal(/\b(?:window\.)?prompt\s*\(/.test(src), false, `${file} must not call prompt()`)
    assert.equal(/\b(?:window\.)?confirm\s*\(/.test(src), false, `${file} must not call confirm()`)
  }
})

test('index.html defines #confirm-modal and #prune-modal without inline styles', () => {
  const html = fs.readFileSync('renderer/index.html', 'utf8')
  for (const id of [
    'confirm-modal', 'confirm-title', 'confirm-body', 'confirm-ok', 'confirm-cancel', 'confirm-close',
    'prune-modal', 'prune-title', 'prune-sub', 'prune-keep-box', 'prune-keep-list', 'prune-spam', 'prune-ok', 'prune-cancel', 'prune-close'
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`)
  }
  assert.equal(/\sstyle=/.test(html), false, 'index.html must not contain inline style attributes')
})

function makeFakeDom () {
  const makeEl = (tag = 'div', id = '') => {
    const classes = new Set(id.endsWith('-modal') || id === 'prune-keep-box' ? ['hidden'] : [])
    const el = {
      tagName: tag.toUpperCase(),
      id,
      type: '',
      value: '',
      checked: false,
      textContent: '',
      className: '',
      children: [],
      listeners: {},
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, on) => (on === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (on ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c)
      },
      appendChild (c) { this.children.push(c); return c },
      addEventListener (ev, fn) { (this.listeners[ev] ||= []).push(fn) },
      focus () {},
      querySelectorAll (sel) {
        const out = []
        const walk = (n) => {
          for (const c of n.children || []) {
            if (sel === 'input[type="checkbox"]:checked' && c.tagName === 'INPUT' && c.type === 'checkbox' && c.checked) out.push(c)
            walk(c)
          }
        }
        walk(this)
        return out
      }
    }
    Object.defineProperty(el, 'innerHTML', {
      get () { return '' },
      set () { el.children = [] }
    })
    return el
  }

  const byId = new Map()
  for (const id of [
    'confirm-modal', 'confirm-title', 'confirm-body', 'confirm-ok', 'confirm-cancel', 'confirm-close',
    'prune-modal', 'prune-title', 'prune-sub', 'prune-keep-box', 'prune-keep-list', 'prune-spam', 'prune-ok', 'prune-cancel', 'prune-close'
  ]) byId.set(id, makeEl('div', id))

  const document = {
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => makeEl(tag)
  }
  return { byId, document }
}

test('appConfirm and pruneDialog modal logic handle keep checkboxes, spam toggle, and cancel', async () => {
  const src = fs.readFileSync('renderer/app.js', 'utf8')
  const start = src.indexOf('function descendants (v, ipk)')
  const end = src.indexOf('// renderTree() and the Invite tree sub-tabs live in tree-ui.js')
  assert.ok(start > 0 && end > start)
  const snippet = src.slice(start, end)

  const { byId, document } = makeFakeDom()
  const sent = []
  const fakeTree = {
    nodes: [
      { ipk: 'owner', nick: 'Owner', parent: null, banned: false },
      { ipk: 'bad', nick: 'Mallory', parent: 'owner', banned: false },
      { ipk: 'kid1', nick: 'Alice', parent: 'bad', banned: false },
      { ipk: 'kid2', nick: 'Bob', parent: 'kid1', banned: false },
      { ipk: 'kid3', nick: 'AlreadyOut', parent: 'bad', banned: true }
    ]
  }
  const ctx = {
    document,
    $: (id) => byId.get(id),
    activeRoom: () => ({ tree: fakeTree }),
    treeNick: (v, ipk) => v.nodes.find((n) => n.ipk === ipk)?.nick || ipk,
    send: (m) => sent.push(m)
  }
  vm.runInNewContext(snippet + '\nthis._exports = { appConfirm, closeConfirm, pruneDialog, submitPrune, closePrune };', ctx)
  const { appConfirm, closeConfirm, pruneDialog, submitPrune, closePrune } = ctx._exports

  // appConfirm resolves true on OK and false on cancel
  const p1 = appConfirm('Are you sure?', { title: 'Test', ok: 'Yes', danger: true })
  assert.equal(byId.get('confirm-modal').classList.contains('hidden'), false)
  assert.equal(byId.get('confirm-ok').classList.contains('off'), true)
  closeConfirm(true)
  assert.equal(await p1, true)
  assert.equal(byId.get('confirm-modal').classList.contains('hidden'), true)

  const p2 = appConfirm('Cancel me')
  closeConfirm(false)
  assert.equal(await p2, false)

  // pruneDialog with branch + descendants: check Alice to keep, toggle spam on, submit
  pruneDialog(fakeTree.nodes[1], true)
  assert.equal(byId.get('prune-modal').classList.contains('hidden'), false)
  assert.equal(byId.get('prune-keep-box').classList.contains('hidden'), false)
  const rows = byId.get('prune-keep-list').children
  assert.equal(rows.length, 2, 'only non-banned descendants listed')
  rows[0].children[0].checked = true // keep Alice (kid1), remove Bob (kid2)
  byId.get('prune-spam').checked = true
  submitPrune()
  assert.equal(byId.get('prune-modal').classList.contains('hidden'), true)
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ cmd: 'tree-prune', target: 'bad', branch: true, keep: ['kid1'], spam: true }])

  // Cancelling pruneDialog sends nothing
  pruneDialog(fakeTree.nodes[1], false)
  assert.equal(byId.get('prune-keep-box').classList.contains('hidden'), true)
  closePrune()
  assert.equal(sent.length, 1)
})
