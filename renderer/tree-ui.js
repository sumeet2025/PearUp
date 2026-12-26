'use strict'

/*
 * 🌳 Invite tree tab: a sub-bar (Tree / Invites / Reports / Rules / Log) and, in
 * the Tree sub-tab, the tree on the left with an inspector on the right.
 * Plain script, loaded before app.js; it uses helpers from app.js ($, el,
 * actBtn, send, treeNick, pruneDialog, openInvite ...) when it runs.
 */

function treeUiState (R) {
  if (!R.ui) R.ui = { sub: 'tree', sel: null, collapsed: new Set(), showUsed: false }
  return R.ui
}

// does this report still need a look? (0.4.0 reports: open or waiting for review;
// reports with points: open at some level)
const repOpen = (r) => (r.legacy === false ? r.status === 'open' : (!r.dismissed || r.review))

// per-render lookups over the (already filtered) view
function treeIndex (v) {
  const byId = new Map(v.nodes.map((n) => [n.ipk, n]))
  const kids = new Map()
  for (const n of v.nodes) {
    if (!n.parent || !byId.has(n.parent)) continue
    if (!kids.has(n.parent)) kids.set(n.parent, [])
    kids.get(n.parent).push(n)
  }
  for (const list of kids.values()) list.sort((a, b) => a.ts - b.ts)
  const subtree = (ipk) => {
    const out = []
    const walk = (x) => { const n = byId.get(x); if (!n || out.includes(n)) return; out.push(n); for (const k of kids.get(x) || []) walk(k.ipk) }
    walk(ipk)
    return out
  }
  const confirmed = new Set()
  for (const p of v.prunes) if (!p.undone) for (const x of p.confirmed) confirmed.add(x)
  const openReps = new Map() // target -> reports that still need a look
  for (const r of v.reports) {
    const t = byId.get(r.target)
    if (!t || t.banned) continue
    if (repOpen(r)) {
      if (!openReps.has(r.target)) openReps.set(r.target, [])
      openReps.get(r.target).push(r)
    }
  }
  return { byId, kids, subtree, confirmed, openReps }
}

const peersIn = (idx, ipk) => idx.subtree(ipk).filter((n) => !n.banned).length

function spammersInvited (idx, ipk) {
  return (idx.kids.get(ipk) || []).filter((k) => idx.confirmed.has(k.ipk)).length
}

const limitText = (n) => (n > 0 ? String(n) : 'off')

function badge (text, cls, title) {
  const b = el('span', 'tv-badge ' + cls, text)
  if (title) b.title = title
  return b
}

// colored badges only for real issues
function issueBadges (v, idx, n, collapsed) {
  const out = []
  const reps = idx.openReps.get(n.ipk) || []
  const open = reps.filter((r) => r.legacy === false || !r.dismissed).length
  const review = reps.length - open
  if (open) out.push(badge(`${open} report${open === 1 ? '' : 's'}`, 'tv-amber', 'Open spam reports'))
  if (review) out.push(badge(`${review} to review`, 'tv-blue', 'An inviter marked a report not spam; the owner or an admin should look'))
  if (idx.confirmed.has(n.ipk)) out.push(badge('spammer', 'tv-red', 'Removed for spam'))
  const sp = spammersInvited(idx, n.ipk)
  if (sp) out.push(badge(`${sp} spammer${sp === 1 ? '' : 's'}`, 'tv-red', `Confirmed spammers this person invited (${v.rules ? v.rules.spammerInvited : 30} points each)`))
  // trust points show to the member themselves and to the owner and admins, only when below the start
  if (n.points != null && v.rules && n.points < v.rules.start && !n.banned) {
    out.push(badge(`${n.points} pts`, n.flagged ? 'tv-red' : n.points < v.rules.noInvites ? 'tv-amber' : 'tv-gray', 'Trust points (everyone starts at ' + v.rules.start + ')'))
  }
  if (n.flagged) out.push(badge('flagged', 'tv-red', `Under ${v.rules ? v.rules.flag : 20} trust points: the owner and admins should look`))
  if (n.autoRevoked || n.rightsRevoked) out.push(badge('no invites', 'tv-gray', 'Invite rights are off'))
  if (collapsed) {
    // problems hiding in a collapsed branch still show on its head
    let hidden = 0
    for (const d of idx.subtree(n.ipk)) if (d.ipk !== n.ipk && ((idx.openReps.get(d.ipk) || []).length || idx.confirmed.has(d.ipk))) hidden++
    if (hidden) out.push(badge(`⚠ ${hidden} below`, 'tv-amber', 'There are reports or spammers further down this branch'))
  }
  return out
}

/* ------------------------------------------------------------ tree + inspector */
function renderTreeMap (R, v, idx, ui) {
  const staff = v.myRole === 'owner' || v.myRole === 'admin'
  const total = v.nodes.filter((n) => !n.banned).length
  $('tree-map-h').textContent = (staff ? '🌳 Who invited whom' : '🌳 Your branch') +
    (staff ? ` (${total}${R.max ? '/' + R.max : ''})` : ` (${total})`)

  const ul = $('tree-map')
  ul.innerHTML = ''
  const roots = v.nodes.filter((n) => !n.parent || !idx.byId.has(n.parent)).sort((a, b) => a.ts - b.ts)
  const renderNode = (n, depth) => {
    const li = el('li', 'tv-node')
    const kids = idx.kids.get(n.ipk) || []
    const collapsed = ui.collapsed.has(n.ipk)
    const row = el('div', 'tv-row' + (n.banned ? ' banned' : '') + (ui.sel === n.ipk ? ' sel' : ''))
    row.dataset.ipk = n.ipk
    row.tabIndex = 0
    row.setAttribute('role', 'treeitem')
    const caret = el('button', 'tv-caret' + (kids.length ? '' : ' none'), kids.length ? (collapsed ? '▸' : '▾') : '')
    caret.type = 'button'
    caret.title = kids.length ? (collapsed ? 'Expand' : 'Collapse') : ''
    caret.onclick = (e) => {
      e.stopPropagation()
      if (!kids.length) return
      if (collapsed) ui.collapsed.delete(n.ipk); else ui.collapsed.add(n.ipk)
      renderTree()
    }
    row.appendChild(caret)
    row.appendChild(el('span', n.online ? 'dot-on' : 'dot-off'))
    row.appendChild(el('span', 'nm', n.nick || n.ipk.slice(0, 8)))
    if (n.ipk === v.me) row.appendChild(el('span', 'badge', 'you'))
    if (n.role === 'owner') row.appendChild(el('span', 'badge badge-host', 'owner'))
    if (n.role === 'admin') row.appendChild(el('span', 'badge badge-admin', 'admin'))
    if (n.byOwner && !n.banned) row.appendChild(el('span', 'badge badge-owner-inv', 'Invited by owner'))
    if (n.banned) row.appendChild(el('span', 'badge badge-removed', 'removed'))
    const peers = peersIn(idx, n.ipk)
    if (kids.length && peers > 1) row.appendChild(el('span', 'tv-pill', `${peers} peers`))
    for (const b of issueBadges(v, idx, n, collapsed && kids.length)) row.appendChild(b)
    const pick = () => { ui.sel = n.ipk; renderTree() }
    row.onclick = pick
    row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick() } }
    li.appendChild(row)
    if (kids.length && !collapsed && depth < 40) {
      const cu = el('ul', 'tv-children')
      for (const k of kids) cu.appendChild(renderNode(k, depth + 1))
      li.appendChild(cu)
    }
    return li
  }
  for (const r of roots) ul.appendChild(renderNode(r, 0))
}

function highlightRows (ids, on) {
  for (const row of document.querySelectorAll('#tree-map .tv-row')) {
    row.classList.toggle('tv-hl', on && ids.has(row.dataset.ipk))
  }
}

// one report with the judgement buttons the viewer may use
function reportRow (v, r, idx, opts = {}) {
  if (r.legacy === false) return pointsReportRow(v, r, idx, opts)
  return legacyReportRow(v, r, idx, opts)
}

// where a report is: an inviter level, or the owner and admins
function levelName (r, l) {
  if (l >= r.L) return 'the owner and admins'
  return r.L > 1 ? `inviter level ${l + 1} of ${r.L}` : 'the inviter'
}

function stepText (v, s) {
  if (s.t === 'verdict') return `${treeNick(v, s.by)}: ${s.v === 'confirm' ? 'spam' : 'not spam'}`
  if (s.t === 'appeal') return `appealed (${s.cost} points)`
  if (s.t === 'skip') return `${s.voters.length} votes moved it up`
  return s.t
}

// a report with trust points: where it is, what happened, and the buttons this viewer may use
function pointsReportRow (v, r, idx, { withTarget = true } = {}) {
  const target = idx.byId.get(r.target)
  const removed = target && target.banned
  const mine = r.by === v.me
  const li = el('li', 'report-row' + (r.status !== 'open' || removed ? ' done' : ''))
  const by = mine ? 'You' : treeNick(v, r.by)
  const who = r.unreadable
    ? `🚩 ${by} filed a malformed report (staff cannot open it)`
    : withTarget
      ? `🚩 ${by} reported ${treeNick(v, r.target)}${r.text ? `: "${r.text}"` : ''}`
      : `🚩 ${by}${r.text ? `: "${r.text}"` : ' reported them'}`
  li.appendChild(el('div', '', who))
  const bits = []
  if (r.status === 'open') {
    bits.push(`open · with ${levelName(r, r.lvl)} · ${fmtAgo(r.ts)}`)
    if (r.votes) bits.push(`votes ${r.voteWeight} / ${v.rules ? v.rules.votesToSkip : 3}`)
  } else if (r.status === 'confirmed') {
    bits.push(`spam${r.final ? ' (final)' : ''}`)
    if (mine) bits.push(`you got ${r.paidOut != null ? r.paidOut : r.stakes} points back`)
  } else {
    bits.push(`not spam${r.final ? ' (final)' : ''}`)
    if (mine) bits.push(r.final ? `you lost ${r.stakes} points` : `${r.stakes} points staked`)
  }
  if (removed) bits.push('removed')
  if (r.role === 'v') bits.push('you may vote')
  li.appendChild(el('div', 'tree-meta', bits.join(' · ')))
  if (r.steps.length) li.appendChild(el('div', 'tree-meta', r.steps.map((x) => stepText(v, x)).join(' → ')))
  if (r.unreadable) {
    li.appendChild(el('div', 'tree-meta', '⚠ Staff cannot open this report (the reporter omitted staff keys). Mark it Not spam to dismiss it and take their stake.'))
  }
  if (r.bogusJudges && r.bogusJudges.length) {
    const names = r.bogusJudges.map((j) => treeNick(v, j)).join(', ')
    li.appendChild(el('div', 'tree-meta', `⚠ Warning: ${names} ruled on this report but did not invite ${treeNick(v, r.target)}. Confirming or overturning them may be a framing attempt.`))
  }
  const acts = el('div', 'tv-acts')
  if (r.canRule) {
    const name = treeNick(v, r.target)
    const staffView = v.myRole === 'owner' || v.myRole === 'admin'
    if (!r.unreadable && (r.status !== 'confirmed' || (staffView && !r.final))) {
      acts.appendChild(actBtn(r.status === 'confirmed' ? 'Confirm spam (+bonus)' : 'Spam', staffView
        ? 'The report is right. The reporter gets their points back plus a bonus; anyone who said "not spam" before loses points.'
        : 'The report is right. The reporter gets their stake back (staff can confirm later for the bonus).', async () => {
        const remove = !!(target && target.canAct && !removed && await appConfirm(`Also remove ${name} from the room?`, { title: 'Remove spammer', ok: 'Remove', cancel: 'Keep in room', danger: true }))
        send({ cmd: 'tree-verdict', report: r.id, vd: 'confirm', remove })
      }, true))
    }
    if (r.status !== 'dismissed' || !r.final) {
      acts.appendChild(actBtn('Not spam', r.ruleLevel >= r.L ? 'Close the report. The reporter loses what they staked. This is final.' : 'Close the report. The reporter can appeal to the next level up; if they are right there, you lose points.', () => send({ cmd: 'tree-verdict', report: r.id, vd: 'dismiss' })))
    }
  }
  if (r.canVote) acts.appendChild(actBtn('Vote: send it up', 'You are outside this branch. Enough votes move the report to the next level up for free.', () => send({ cmd: 'tree-vote', report: r.id })))
  if (r.canAppeal) acts.appendChild(actBtn(`Appeal (${r.appealCost} points)`, `Send the report to ${levelName(r, r.lvl + 1)}. If they say spam you get every stake back. The bonus is paid only if the owner or an admin confirms the report.`, async () => { if (await appConfirm(`Appeal to ${levelName(r, r.lvl + 1)}? It costs ${r.appealCost} points, which you get back if they agree it is spam.`, { title: 'Appeal report', ok: 'Appeal' })) send({ cmd: 'tree-appeal', report: r.id }) }))
  if (acts.childNodes.length) li.appendChild(acts)
  return li
}

// a report from 0.4.0 (no points): open / not spam / reopened
function legacyReportRow (v, r, idx, { withTarget = true } = {}) {
  const staff = v.myRole === 'owner' || v.myRole === 'admin'
  const target = idx.byId.get(r.target)
  const removed = target && target.banned
  const li = el('li', 'report-row' + (r.dismissed || removed ? ' done' : ''))
  const who = withTarget
    ? `🚩 ${treeNick(v, r.by)} reported ${treeNick(v, r.target)}${r.text ? `: "${r.text}"` : ''}`
    : `🚩 ${treeNick(v, r.by)}${r.text ? `: "${r.text}"` : ' reported them'}`
  li.appendChild(el('div', '', who))
  const dm = r.dismissed
  const dmWho = dm ? treeNick(v, dm.by) : ''
  const meta = dm
    ? (dm.staff ? `not spam, decided by ${dmWho}${dm.first ? ` (after ${treeNick(v, dm.first)})` : ''}` : `marked not spam by ${dmWho}, the person who invited them${r.review ? ' · waiting for the owner or an admin to look' : ''}`)
    : removed ? 'removed'
      : `open · ${fmtAgo(r.ts)}${target && target.parent ? ` · invited by ${treeNick(v, target.parent)}` : ''}${r.overruled ? ` · reopened by ${treeNick(v, r.overruled.by)} (${treeNick(v, r.overruled.inviter)} had marked it not spam)` : ''}`
  li.appendChild(el('div', 'tree-meta', meta))
  if (!removed) {
    const acts = el('div', 'tv-acts')
    if (!dm && target && target.canAct) {
      acts.appendChild(actBtn('Remove for spam', 'Remove them and count a confirmed spammer', async () => { if (await appConfirm(`Remove ${treeNick(v, r.target)} as a confirmed spammer?`, { title: 'Remove for spam', ok: 'Remove', danger: true })) send({ cmd: 'tree-prune', target: r.target, branch: false, spam: true, keep: [] }) }, true))
    }
    if (r.canDismiss) acts.appendChild(actBtn(dm ? 'Agree: not spam' : 'Not spam', staff ? 'Dismiss the report. It counts as a false report for the reporter.' : 'Dismiss the report. The owner and admins are told and can reopen it.', () => send({ cmd: 'tree-dismiss', report: r.id })))
    if (r.canReopen) acts.appendChild(actBtn('Reopen', 'Put the report back as open. Only the owner or an admin can dismiss it after that.', () => send({ cmd: 'tree-reopen', report: r.id })))
    if (acts.childNodes.length) li.appendChild(acts)
  }
  return li
}

function statRow (label, value, warn) {
  const r = el('div', 'tv-stat')
  r.appendChild(el('span', '', label))
  r.appendChild(el('span', 'tv-val' + (warn ? ' warn' : ''), value))
  return r
}

function renderInspector (R, v, idx, ui) {
  const box = $('tv-inspector')
  box.innerHTML = ''
  const n = idx.byId.get(ui.sel)
  if (!n) { box.appendChild(el('div', 'tv-empty', 'Click a person in the tree.')); return }
  const staff = v.myRole === 'owner' || v.myRole === 'admin'
  const name = n.nick || n.ipk.slice(0, 8)
  const kids = idx.kids.get(n.ipk) || []

  const head = el('div', 'tv-ihead')
  head.appendChild(el('span', n.online ? 'dot-on' : 'dot-off'))
  head.appendChild(el('span', 'tv-iname', name))
  head.appendChild(el('span', 'tv-ionline', n.banned ? 'removed' : n.online ? 'online' : 'offline'))
  if (n.ipk === v.me) head.appendChild(el('span', 'badge', 'you'))
  if (n.role === 'owner') head.appendChild(el('span', 'badge badge-host', 'owner'))
  if (n.role === 'admin') head.appendChild(el('span', 'badge badge-admin', 'admin'))
  box.appendChild(head)

  const parent = n.parent ? (idx.byId.get(n.parent) || (n.ipk === v.me && v.invitedBy ? { ipk: v.invitedBy.ipk, nick: v.invitedBy.nick } : null)) : null
  const inv = n.parent === null ? 'Created the room' : (parent ? `${n.viaGroup ? `Joined through ${n.viaGroupLabel ? `group link '${n.viaGroupLabel}'` : 'a group link'} from` : 'Invited by'} ${parent.nick || parent.ipk.slice(0, 8)}` : (n.ipk === v.me && v.invitedBy ? `Invited by ${v.invitedBy.nick || v.invitedBy.ipk.slice(0, 8)}` : 'Invited by someone outside your branch'))
  const size = peersIn(idx, n.ipk)
  box.appendChild(el('div', 'tv-isub', `${inv} · ${size} ${size === 1 ? 'person' : 'people'} in branch`))

  // what happened to them
  const notes = []
  for (const p of n.removedBy) notes.push(`Removed by ${treeNick(v, p.by)}${p.spam ? ' for spam' : ''}${p.branch && p.target !== n.ipk ? ` (with ${treeNick(v, p.target)}'s branch)` : ''} · ${fmtAgo(p.ts)}`)
  const rules = v.rules || {}
  for (const a of v.auto.filter((x) => x.target === n.ipk)) {
    if (a.kind === 'flag') notes.push(`Flagged: ${a.points} trust points, under ${rules.flag}. The owner and admins should look.`)
    if (a.kind === 'invite') notes.push(`Can't invite: ${a.points} trust points, under ${rules.noInvites}`)
    if (a.kind === 'report') notes.push(`Can't report: ${a.points} trust points, under the ${rules.stake}-point stake`)
  }
  if (n.rightsRevoked) notes.push('Invite rights taken away')
  if (n.overrides.length) notes.push('The owner allows: ' + n.overrides.map((w) => ({ invite: 'invites whatever the points', remove: 'staying (older rule)', report: 'reports whatever the points' })[w]).join(', '))
  if (n.via === 'legacy') notes.push('Came over from the old room')
  if (n.byOwner) notes.unshift('Invited directly by the owner')
  for (const t of notes) box.appendChild(el('div', 'tv-note', t))

  // trust points (for the member themselves and for the owner and admins) and counters
  box.appendChild(el('h4', 'tv-h', 'Trust'))
  const sp = spammersInvited(idx, n.ipk)
  const stats = el('div', 'tv-stats')
  if (n.role === 'owner') stats.appendChild(statRow('Trust points', 'owner · not scored', false))
  if (n.points != null) {
    const lim = n.flagged ? ` · under ${rules.flag}: flagged` : n.autoRevoked ? ` · under ${rules.noInvites}: no invites` : ''
    stats.appendChild(statRow('Trust points', `${n.points}${lim}`, n.points < (rules.noInvites || 50)))
  }
  stats.appendChild(statRow('Confirmed spammers invited', sp ? `${sp}  (−${sp * (rules.spammerInvited || 30)} points)` : '0', sp > 0))
  const openN = (idx.openReps.get(n.ipk) || []).length
  const removedBelow = idx.subtree(n.ipk).filter((x) => x.banned).length
  stats.appendChild(statRow('Open reports', String(openN), openN > 0))
  stats.appendChild(statRow('Removed in branch', String(removedBelow), false))
  if (n.counts) {
    stats.appendChild(statRow('Reports made / ended "not spam"', `${n.counts.reportsMade} / ${n.counts.falseReports}`, n.counts.falseReports > 0))
    if (n.counts.overturned) stats.appendChild(statRow('Verdicts overturned', String(n.counts.overturned), true))
    // invites this member created themselves (used, unused or cancelled); not their invitees' invites
    stats.appendChild(statRow('Invites created by them', n.quota > 0 ? `${n.invitesMade} / ${n.quota}${n.extraInvites ? `  (${n.extraInvites} extra given)` : ''}` : `${n.invitesMade}  (no limit)`, false))
  }
  if (n.ipk === v.me && v.invitesLeft >= 0) stats.appendChild(statRow('Invites you have left', String(v.invitesLeft), v.invitesLeft === 0))
  box.appendChild(stats)
  // my own points history
  if (n.ipk === v.me && v.ledger && v.ledger.length) {
    const why = { stake: 'reported someone', confirmed: 'report confirmed', appeal: 'appealed', overturned: 'a verdict of yours was overturned', 'overturned-report': 'a confirmed report was overturned', 'spammer-invited': 'someone you invited was removed for spam', 'spammer-undone': 'that removal was undone' }
    const lu = el('ul', 'tv-ledger')
    for (const e of v.ledger.slice(-6).reverse()) lu.appendChild(el('li', '', `${e.d > 0 ? '+' : ''}${e.d} · ${why[e.why] || e.why} · ${fmtAgo(e.ts)}`))
    box.appendChild(lu)
  }

  // reports about this person (judging happens here)
  const reps = v.reports.filter((r) => r.target === n.ipk && !n.banned)
  if (reps.length) {
    box.appendChild(el('h4', 'tv-h', `Reports about ${name} (${reps.length})`))
    const ru = el('ul', 'space-y-2')
    for (const r of reps.sort((a, b) => (repOpen(a) ? 0 : 1) - (repOpen(b) ? 0 : 1) || b.ts - a.ts)) ru.appendChild(reportRow(v, r, idx, { withTarget: false }))
    box.appendChild(ru)
  }

  // moderation: only what this viewer may do
  const safe = []
  const danger = []
  const owner = v.myRole === 'owner'
  if (n.canAct && !n.banned) {
    safe.push(n.rightsRevoked
      ? actBtn('Allow invites', 'Give back invite rights', () => send({ cmd: 'tree-rights', target: n.ipk, invite: true }))
      : actBtn('Stop invites', 'Take away invite rights without removing them', () => send({ cmd: 'tree-rights', target: n.ipk, invite: false })))
  }
  if (owner && n.role !== 'owner' && !n.banned) {
    safe.unshift(n.role === 'admin'
      ? actBtn('Remove admin', 'Take away the admin role', () => send({ cmd: 'tree-role', target: n.ipk, role: 'member' }))
      : actBtn('Make admin', 'Admins can remove any branch and judge reports', () => send({ cmd: 'tree-role', target: n.ipk, role: 'admin' })))
  }
  if (v.canReport && n.ipk !== v.me && !n.banned && n.role !== 'owner') {
    safe.push(actBtn('⚑ Flag', `Report this member as spam (stakes ${rules.stake || 5} points)`, async () => { if (await appConfirm(`Report ${name} as spam?\n\nThis stakes ${rules.stake || 5} of your trust points. If the report is confirmed you get them back. The bonus of ${rules.bonus || 5} is paid only when the owner or an admin confirms the report, or removes the reported member for spam. If it is dismissed you lose them, but you can appeal.\n\nThe people who invited ${name}, the owner and admins, and a few members outside ${name}'s branch who may vote will see your report. ${name} won't.`, { title: 'Flag member', ok: 'Report', danger: true })) send({ cmd: 'tree-report', target: n.ipk, reason: 'spam' }) }))
  }
  if (n.canGrantInvites && !n.banned) {
    // more invites for a member who used theirs up, or a fresh start
    const wrap = el('span', 'tv-give')
    const num = document.createElement('input')
    num.type = 'number'; num.min = 1; num.max = 100; num.value = 5; num.className = 'pol-in tv-give-n'
    num.title = 'How many more invites'
    const give = actBtn('Give more invites (+5)', 'Let them create more invites, on top of their quota', () => send({ cmd: 'tree-invites-give', target: n.ipk, n: Number(num.value) || 1 }))
    num.oninput = () => { give.textContent = `Give more invites (+${Math.max(1, Math.min(100, Math.floor(Number(num.value)) || 1))})` }
    wrap.appendChild(num)
    wrap.appendChild(give)
    safe.push(wrap)
    safe.push(actBtn('Reset invites', 'Set their count of invites made back to 0 and drop any extra invites', async () => { if (await appConfirm(`Reset the invites of ${name}? Their count of invites made goes back to 0 and any extra invites are removed.`, { title: 'Reset invites', ok: 'Reset' })) send({ cmd: 'tree-invites-reset', target: n.ipk }) }))
  }
  if (owner) {
    for (const p of n.removedBy) if (p.target === n.ipk) safe.push(actBtn('Undo removal', 'Let them (and anyone removed with them) back in', () => send({ cmd: 'tree-unprune', prune: p.prune })))
    for (const a of v.auto.filter((x) => x.target === n.ipk && x.kind !== 'flag')) safe.push(actBtn({ invite: 'Allow invites anyway', report: 'Allow reports anyway' }[a.kind], 'Let them do this whatever their points', () => send({ cmd: 'tree-override', target: n.ipk, what: a.kind })))
  }
  if (n.canAct && !n.banned) {
    danger.push(actBtn(`Remove ${name}`, 'Remove this member for everyone. The people they invited stay.', () => pruneDialog(n, false), true))
    if (kids.length) {
      const set = new Set(idx.subtree(n.ipk).filter((x) => !x.banned).map((x) => x.ipk))
      const b = actBtn(`Remove branch (${set.size})`, 'Remove this member and everyone they invited. You can keep some of them.', () => { highlightRows(set, false); pruneDialog(n, true) }, true)
      b.onmouseenter = () => highlightRows(set, true)
      b.onmouseleave = () => highlightRows(set, false)
      b.onfocus = b.onmouseenter
      b.onblur = b.onmouseleave
      danger.push(b)
    }
  }
  box.appendChild(el('h4', 'tv-h', 'Moderation'))
  if (!safe.length && !danger.length) {
    box.appendChild(el('div', 'tv-note', n.ipk === v.me ? 'This is you.' : 'There is nothing you can do for this person.'))
  } else {
    if (safe.length) { const r = el('div', 'tv-acts'); safe.forEach((b) => r.appendChild(b)); box.appendChild(r) }
    if (danger.length) { const r = el('div', 'tv-acts tv-danger'); danger.forEach((b) => r.appendChild(b)); box.appendChild(r) }
  }
}

/* ---------------------------------------------------------------- invites */
function renderInvitesPane (R, v, ui) {
  const ul = $('tree-my-invites')
  ul.innerHTML = ''
  const staff = v.myRole === 'owner' || v.myRole === 'admin'
  // my own invites, plus every group link when I am the owner or an admin (any of us can revoke them)
  const mine = v.invites.filter((i) => i.by === v.me || (staff && i.group)).slice().reverse()
  const open = mine.filter((i) => i.status === 'open')
  const closed = mine.filter((i) => i.status !== 'open')
  const rows = ui.showUsed ? mine : open
  if (!rows.length) ul.appendChild(el('li', 'tv-empty', open.length ? '' : 'No open invites. Use Invite at the top to make one.'))
  for (const inv of rows) {
    if (inv.group) { ul.appendChild(groupRow(R, v, inv)); continue }
    const li = el('li', 'tv-invite' + (inv.status === 'open' ? '' : ' closed'))
    const words = inv.mode === 'high' ? 12 : 6
    const text = inv.status === 'open'
      ? `${words}-word invite · expires ${new Date(inv.exp).toLocaleString()}`
      : `${words}-word invite · ${inv.status === 'used' ? `used by ${treeNick(v, inv.usedBy)}` : inv.status}`
    li.appendChild(el('span', 'tv-itext', text))
    if (inv.status === 'open') {
      const msgs = R.inviteMsgs || {}
      const acts = el('span', 'tv-iacts')
      if (msgs[inv.id]) acts.appendChild(actBtn('Show', 'Show the words and QR code again', () => { openInvite(msgs[inv.id]) }))
      acts.appendChild(actBtn('Cancel', 'Cancel this invite', async () => { if (await appConfirm('Cancel this invite? The words will stop working.', { title: 'Cancel invite', ok: 'Cancel invite', danger: true })) send({ cmd: 'invite-cancel', id: inv.id }) }, true))
      li.appendChild(acts)
    }
    ul.appendChild(li)
  }
  const t = $('tv-show-used')
  t.classList.toggle('hidden', closed.length === 0)
  const used = closed.filter((i) => i.status === 'used' || i.status === 'full').length
  t.textContent = ui.showUsed ? 'Hide used' : (used === closed.length ? `Show used (${used})` : `Show used & closed (${closed.length})`)
  return open.length
}

// A group link: how many people used it so far, who they are, and a revoke button.
function groupRow (R, v, inv) {
  const li = el('li', 'tv-invite group' + (inv.status === 'open' ? '' : ' closed'))
  const n = inv.uses.length
  const limit = inv.limit > 0 ? `${n} / ${inv.limit}` : `${n}`
  const until = new Date(inv.exp).toLocaleString()
  const state = { open: '', full: ' · full', expired: ' · expired', cancelled: ' · revoked' }[inv.status] || ''
  const top = el('div', 'tv-irow')
  const label = el('span', 'tv-itext')
  label.appendChild(el('span', 'tv-tag', 'Group link'))
  if (inv.label) label.appendChild(el('span', 'tv-glabel', `'${inv.label}' `))
  label.appendChild(document.createTextNode(`${inv.limit > 0 ? `up to ${inv.limit} people` : 'no limit'} · until ${until}${state}`))
  top.appendChild(label)
  const acts = el('span', 'tv-iacts')
  const msgs = R.inviteMsgs || {}
  if (inv.status === 'open' && msgs[inv.id]) acts.appendChild(actBtn('Show', 'Show the words and QR code again', () => { openInvite(msgs[inv.id]) }))
  if (inv.canRevoke && inv.status !== 'cancelled' && inv.status !== 'expired') {
    acts.appendChild(actBtn('Revoke', 'Stop this link. People who already joined stay.', async () => {
      if (await appConfirm('Revoke this group link? The words stop working for new people. Anyone who already joined stays in the room.', { title: 'Revoke group link', ok: 'Revoke', danger: true })) send({ cmd: 'invite-cancel', id: inv.id })
    }, true))
  }
  top.appendChild(acts)
  li.appendChild(top)
  const made = inv.by === v.me ? '' : `made by ${treeNick(v, inv.by)} · `
  li.appendChild(el('div', 'tv-uses', `${made}${limit} ${n === 1 ? 'use' : 'uses'}${n ? ': ' + inv.uses.map((k) => treeNick(v, k)).join(', ') : ''}`))
  if (inv.limit > 0) {
    const bar = el('div', 'tv-meter')
    const fill = document.createElement('i')
    fill.style.width = Math.min(100, Math.round((n / inv.limit) * 100)) + '%'
    bar.appendChild(fill)
    li.appendChild(bar)
  }
  return li
}

/* ------------------------------------------------------------------ rules */
// The trust points rules, in words (the numbers come from the app, the same on every device).
function pointsRules (p) {
  return [
    `Everyone starts with ${p.start} trust points.`,
    `Reporting someone as spam stakes ${p.stake} points. If the report is confirmed you get them back. The bonus of ${p.bonus} is paid only when the owner or an admin confirms the report, or removes the reported member for spam. If it is dismissed you lose them.`,
    `A report goes first to the person who invited the reported member. If they say "not spam", the reporter can appeal one level up the invite chain, until it reaches the owner and admins. Appeals cost ${p.appeal}, then ${p.appeal + p.appealStep}, then ${p.appeal + p.appealStep * 2} …, and come back with the stake when the report is confirmed.`,
    `When the owner or an admin says "spam", everyone below who said "not spam" loses ${p.overturned} points. A "spam" from a lower level does not take those points.`,
    `Up to ${p.voters} members at the same level, from outside the reported member's branch, can vote. Votes count by the voter's points (up to ${p.voteWeightMax}× each); ${p.votesToSkip} full votes move the report up a level for free.`,
    `Inviting someone who is removed for spam costs ${p.spammerInvited} points.`,
    `Under ${p.noInvites} points: no invites. Under ${p.flag}: flagged for the owner and admins. Under ${Math.max(p.minReport, p.stake)}: no reports.`,
    `At most ${p.openReports} of your reports can be waiting at once. Admins are scored too, but these limits don't apply to them. The room owner is never scored.`
  ]
}

// The owner's report settings: label, and what it does. Everyone sees them; only the owner can edit.
const RULE_FIELDS = [
  ['stake', 'Report stake (points)', 'Staked when someone reports a member'],
  ['bonus', 'Confirmed bonus (points)', 'Paid on top of the stake only when the owner or an admin confirms the report, or removes the reported member for spam'],
  ['appeal', 'First appeal costs (points)', 'What the first appeal costs'],
  ['appealStep', 'Each further appeal costs more by', 'Added to the cost of every further appeal'],
  ['overturned', 'Overturned judge loses (points)', 'For each judge a higher level overturns'],
  ['spammerInvited', 'Inviter of a removed spammer loses', 'When someone is removed for spam'],
  ['noInvites', 'No invites under (points)', 'Members under this can’t make invites'],
  ['flag', 'Flagged under (points)', 'Members under this are flagged for the owner and admins'],
  ['minReport', 'Least points needed to report', 'Never less than the stake'],
  ['voters', 'Voters per level', 'Peers from outside the branch who may vote on a report'],
  ['votesToSkip', 'Votes needed to skip a level', 'Votes count by points: 100 points is one vote'],
  ['openReports', 'Most open reports per person', 'Reports one member can have waiting at once'],
  ['quota', 'Invites per member (0 = no limit)', 'Invites each member may create in all (used, unused or cancelled); the owner and admins have no limit'],
  ['adminInvites', 'Admins can give more invites', 'Off: only you can give more invites or reset them. On: admins can too, but not to themselves or the owner']
]

function renderRuleFields (v, owner) {
  const box = $('pol-fields')
  if (!box.childNodes.length) {
    for (const [key, label, hint] of RULE_FIELDS) {
      const lab = el('label', '', label)
      const inp = document.createElement('input')
      inp.type = key === 'adminInvites' ? 'checkbox' : 'number'
      inp.className = key === 'adminInvites' ? 'pol-check' : 'pol-in'
      inp.dataset.rule = key
      inp.title = hint
      lab.appendChild(inp)
      lab.appendChild(el('span', 'tv-hint', hint))
      box.appendChild(lab)
    }
  }
  for (const inp of box.querySelectorAll('input[data-rule]')) {
    const k = inp.dataset.rule
    const b = v.ruleBounds && v.ruleBounds[k]
    if (b) { inp.min = b[0]; inp.max = b[1] }
    inp.disabled = !owner // read-only for everyone but the owner
    inp.readOnly = !owner
    if (inp.type === 'checkbox') inp.checked = v.rules[k] === 1
    else if (document.activeElement !== inp) inp.value = v.rules[k]
  }
}

function renderRulesPane (v) {
  const owner = v.myRole === 'owner'
  $('pol-save').classList.toggle('hidden', !owner)
  $('pol-reset').classList.toggle('hidden', !owner)
  $('pol-note').textContent = owner
    ? 'Only you can change these. A change is signed and counts from that moment on: points people already have stay as they are, and every device applies it the same way. You are never scored yourself.'
    : 'Set by the room owner. You can read them but not change them.'
  renderRuleFields(v, owner)
  const ul = $('pol-points')
  ul.innerHTML = ''
  if (v.rules) for (const t of pointsRules(v.rules)) ul.appendChild(el('li', '', t))
}

// "a group link", or "group link 'Family'" when it has a name
function gname (g) {
  return g && g.label ? `group link '${g.label}'` : 'a group link'
}

/* -------------------------------------------------------------------- log */
function renderLogPane (v) {
  const words = { genesis: 'created the room', invite: 'made an invite', cancel: 'cancelled an invite', join: 'joined', adopt: 'moved over from the old room', role: 'changed a role', rights: 'changed invite rights', prune: 'removed', unprune: 'undid a removal', invgive: 'gave more invites to', invreset: 'reset the invites of', report: 'reported', dismiss: 'dismissed a report', reopen: 'reopened a report', verdict: 'decided a report on', appeal: 'appealed a report on', vote: 'voted on a report on', override: 'undid an automatic action', policy: 'changed the room settings' }
  const lu = $('tree-log')
  lu.innerHTML = ''
  for (const e of v.log.slice(-60).reverse()) {
    let t = e.t === 'adopt' ? `${treeNick(v, e.target)} ${words.adopt}` : `${treeNick(v, e.by)} ${words[e.t] || e.t}${e.target && e.t !== 'adopt' ? ' ' + treeNick(v, e.target) : ''}`
    if (e.t === 'invite' && e.group) t = `${treeNick(v, e.by)} made ${gname(e.group)} (${e.group.limit > 0 ? 'up to ' + e.group.limit + ' people' : 'no limit'})`
    if (e.t === 'join' && e.group) t = `${treeNick(v, e.by)} joined via ${e.group.label ? gname(e.group) : treeNick(v, e.group.by) + "'s group link"}`
    if (e.t === 'invgive') t = `${treeNick(v, e.by)} gave ${treeNick(v, e.target)} ${e.n} more invite${e.n === 1 ? '' : 's'}`
    if (e.t === 'verdict') t = `${treeNick(v, e.by)} said ${e.v === 'confirm' ? 'spam' : 'not spam'} on a report${e.target ? ' about ' + treeNick(v, e.target) : ''}`
    lu.appendChild(el('li', '', `${new Date(e.ts).toLocaleString()} · ${t}`))
  }
  for (const a of v.auto) lu.appendChild(el('li', 'text-amber-300/80', `automatic: ${treeNick(v, a.target)} ${a.kind === 'flag' ? 'is flagged' : a.kind === 'invite' ? "can't invite" : "can't report"} (${a.points} points)`))
}

/* ------------------------------------------------------------------- main */
function renderTree () {
  const R = activeRoom()
  if (!R || R.kind !== 'tree' || !R.tree || S.tab !== 'tree') return
  const v = R.tree
  const ui = treeUiState(R)
  const staff = v.myRole === 'owner' || v.myRole === 'admin'
  const idx = treeIndex(v)

  if (!ui.sel || !idx.byId.has(ui.sel)) ui.sel = idx.byId.has(v.me) ? v.me : (v.nodes[0] && v.nodes[0].ipk) || null

  const roleText = { owner: 'the owner 👑', admin: 'an admin 🛡️', member: 'a member' }[v.myRole] || 'not in the tree yet'
  $('tree-me').textContent = `You are ${roleText}. ` +
    (v.canInvite ? (v.invitesLeft < 0 ? 'You can invite people.' : `You have ${v.invitesLeft} invite${v.invitesLeft === 1 ? '' : 's'} left.`) : "You can't invite people right now.") +
    (v.canReport ? '' : " You can't report spam right now.") +
    (v.points != null ? ` You have ${v.points} trust point${v.points === 1 ? '' : 's'}.` : '') +
    (v.ownerExempt ? ' Trust points don’t apply to the owner.' : '')

  // who the owner invited directly: visible to every member
  const oi = $('tree-owner-invited')
  oi.classList.toggle('hidden', !(v.ownerInvited && v.ownerInvited.length))
  oi.textContent = v.ownerInvited && v.ownerInvited.length ? 'Invited by the owner: ' + v.ownerInvited.map((x) => x.nick || x.ipk.slice(0, 8)).join(', ') : ''

  // sub-tabs: Rules for the owner (read-only for admins), Reports only when there are some
  const openInvites = renderInvitesPane(R, v, ui)
  $('tv-st-invites').textContent = `Invites (${openInvites} open)`
  // the count is what needs this person: something to decide, vote on or appeal
  const reportsOpen = v.reports.filter((r) => (r.legacy === false ? (v.alerts || []).includes(r.id) : repOpen(r))).length
  $('tv-st-reports').classList.toggle('hidden', v.reports.length === 0)
  $('tv-st-reports').textContent = reportsOpen ? `Reports (${reportsOpen})` : 'Reports'
  $('tv-st-reports').classList.toggle('tv-st-alert', reportsOpen > 0)
  if (ui.sub === 'reports' && v.reports.length === 0) ui.sub = 'tree'
  for (const b of document.querySelectorAll('#tv-subtabs .tv-st')) b.classList.toggle('tv-st-on', b.dataset.sub === ui.sub)
  for (const k of ['tree', 'invites', 'reports', 'rules', 'log']) $('tv-pane-' + k).classList.toggle('hidden', ui.sub !== k)

  renderTreeMap(R, v, idx, ui)
  renderInspector(R, v, idx, ui)

  const ru = $('tree-reports')
  ru.innerHTML = ''
  const rank = (r) => ((v.alerts || []).includes(r.id) ? 0 : repOpen(r) ? 1 : 2)
  for (const r of v.reports.slice().sort((a, b) => rank(a) - rank(b) || b.ts - a.ts).slice(0, 50)) {
    const li = reportRow(v, r, idx)
    const t = idx.byId.get(r.target)
    if (t) {
      const open = actBtn('Show in tree', 'Select this person in the tree', () => { ui.sel = r.target; ui.sub = 'tree'; renderTree() })
      const acts = li.querySelector('.tv-acts') || li.appendChild(el('div', 'tv-acts'))
      acts.appendChild(open)
    }
    ru.appendChild(li)
  }

  renderRulesPane(v)
  renderLogPane(v)
}

function initTreeUi () {
  for (const b of document.querySelectorAll('#tv-subtabs .tv-st')) {
    b.onclick = () => {
      const R = activeRoom()
      if (!R) return
      treeUiState(R).sub = b.dataset.sub
      renderTree()
    }
  }
  $('tv-show-used').onclick = () => { const R = activeRoom(); if (!R) return; const ui = treeUiState(R); ui.showUsed = !ui.showUsed; renderTree() }

  $('pol-save').onclick = savePolicy
  $('pol-reset').onclick = resetPolicy
}
