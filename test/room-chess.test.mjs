import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestnet, joinedPair } from './helpers.mjs'

const lastChess = (p) => [...p.events].reverse().find((e) => e.ev === 'chess')
const sessionWhere = (pred) => (e) => e.ev === 'chess' && e.session && pred(e.session)

test('chess over the swarm: invite, moves, illegal-move rejection, resign, rematch', { timeout: 90000 }, async (t) => {
  const testnet = await startTestnet()
  const { a, b } = await joinedPair(testnet, 'pear-chess-test')
  t.after(async () => {
    await a.room.destroy()
    await b.room.destroy()
    await testnet.destroy()
  })
  const A = a.room.selfId
  const B = b.room.selfId

  // Ada challenges Grace and takes white
  const invited = b.waitFor((e) => e.ev === 'chess' && e.invite && e.invite.from === A, 10000, 'invite')
  await a.send({ cmd: 'chess-invite', to: B, color: 'w' })
  const inv = (await invited).invite
  assert.equal(inv.white, A)
  assert.equal(inv.black, B)

  const started = a.waitFor(sessionWhere((s) => s.gameId === inv.gameId), 10000, 'session at Ada')
  await b.send({ cmd: 'chess-accept' })
  const sa = (await started).session
  assert.equal(sa.myColor, 'w')
  assert.equal(sa.myTurn, true)
  assert.equal(lastChess(b).session.myColor, 'b')

  const moveAndWait = async (mover, other, from, to, ply) => {
    const seen = other.waitForNext(sessionWhere((s) => s.ply === ply), 10000, `ply ${ply}`)
    await mover.send({ cmd: 'chess-move', move: { from, to } })
    return (await seen).session
  }

  let s = await moveAndWait(a, b, 'e2', 'e4', 1)
  assert.equal(s.myTurn, true)
  s = await moveAndWait(b, a, 'e7', 'e5', 2)
  assert.equal(s.fen, lastChess(b).session.fen)
  assert.deepEqual(s.history, ['e4', 'e5'])

  // out-of-turn local move is refused before it is sent
  const refused = b.waitForNext((e) => e.ev === 'toast' && /not your turn/.test(e.text), 5000, 'refusal')
  await b.send({ cmd: 'chess-move', move: { from: 'd7', to: 'd5' } })
  await refused
  assert.equal(a.room.chess.ply, 2)

  // a modified client sends an illegal move: Grace's board rejects it,
  // and Ada (the bogus sender) is told and flagged as desynced
  const fenBefore = b.room.chess.chess.fen()
  const rejectedAtB = b.waitForNext(sessionWhere((s) => s.lastRejected && s.lastRejected.reason === 'illegal move'), 10000, 'reject at Grace')
  const flaggedAtA = a.waitForNext(sessionWhere((s) => !!s.desync), 10000, 'desync at Ada')
  a.room._sendRaw(B, {
    ch: 'game', g: 'chess', t: 'move', gameId: inv.gameId, ply: 3,
    move: { from: 'e1', to: 'e3' }, fen: 'bogus', san: 'Ke3'
  })
  await rejectedAtB
  const da = (await flaggedAtA).session
  assert.match(da.desync.reason, /illegal move/)
  assert.equal(b.room.chess.chess.fen(), fenBefore)

  // rematch: new game swaps colors (allowed after a desync)
  const reinvite = b.waitForNext((e) => e.ev === 'chess' && e.invite && e.invite.gameId !== inv.gameId, 10000, 'rematch invite')
  await a.send({ cmd: 'chess-new' })
  const inv2 = (await reinvite).invite
  assert.equal(inv2.white, B)
  const started2 = a.waitForNext(sessionWhere((s) => s.gameId === inv2.gameId), 10000, 'rematch at Ada')
  await b.send({ cmd: 'chess-accept' })
  const s2 = (await started2).session
  assert.equal(s2.myColor, 'b')
  assert.equal(s2.desync, null)
  assert.equal(s2.ply, 0)

  // a modified client sends a move out of turn (black moving first): rejected
  const outOfTurn = b.waitForNext(sessionWhere((s) => s.lastRejected && s.lastRejected.reason === 'not your turn'), 10000, 'out of turn at Grace')
  a.room._sendRaw(B, { ch: 'game', g: 'chess', t: 'move', gameId: inv2.gameId, ply: 1, move: { from: 'e7', to: 'e5' }, fen: 'x' })
  await outOfTurn
  assert.equal(b.room.chess.ply, 0)

  // Ada resigns; Grace (white) wins
  const resigned = b.waitForNext(sessionWhere((s) => s.status === 'resigned'), 10000, 'resign at Grace')
  await a.send({ cmd: 'chess-resign' })
  const r = (await resigned).session
  assert.equal(r.winner, 'w')
  assert.equal(r.resignedBy, 'b')
  assert.equal(lastChess(a).session.status, 'resigned')
})
