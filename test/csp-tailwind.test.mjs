import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'

const html = readFileSync(new URL('../renderer/index.html', import.meta.url), 'utf8')
const appJs = readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8')
const tailwindCss = readFileSync(new URL('../renderer/tailwind.css', import.meta.url), 'utf8')

test('index.html loads local tailwind.css and has no external CDN script', () => {
  assert.doesNotMatch(html, /cdn\.tailwindcss\.com/)
  assert.match(html, /<link\s+rel="stylesheet"\s+href="\.\/tailwind\.css"\s*\/>/)
  assert.ok(statSync(new URL('../renderer/tailwind.css', import.meta.url)).size > 1024)
  assert.match(tailwindCss, /\.bg-slate-800/)
  assert.match(tailwindCss, /\.text-emerald-/)
})

test('CSP restricts scripts and styles to self with no unsafe-inline', () => {
  const m = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)
  assert.ok(m, 'CSP meta tag exists')
  const csp = m[1]
  assert.match(csp, /script-src 'self'(?:;|$)/)
  assert.match(csp, /style-src 'self'(?:;|$)/)
  assert.doesNotMatch(csp, /unsafe-inline/)
  assert.doesNotMatch(csp, /https?:\/\//)
})

test('renderer has no inline style attributes that would violate style-src self', () => {
  assert.doesNotMatch(html, /\sstyle=/)
  assert.doesNotMatch(appJs, /\sstyle=/)
})
