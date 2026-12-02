import test from 'node:test'
import assert from 'node:assert/strict'
import { ChessSession } from '../lib/chess-session.mjs'

const W = 'white-peer'
const B = 'black-peer'
const pair = () => [
  new ChessSession({ gameId: 'g1', white: W, black: B, selfId: W }),
  new ChessSession({ gameId: 'g1', white: W, black: B, selfId: B })
]

function play (from, to, mover, receiver, promotion) {
  const r = mover.localMove({ from, to, promotion })
  assert.ok(r.ok, `local ${from}-${to}: ${r.error}`)
  const rr = receiver.remoteMove(mover.selfId, { gameId: 'g1', ...r.payload })
  assert.ok(rr.ok, `remote ${from}-${to}: ${rr.error}`)
  assert.equal(mover.chess.fen(), receiver.chess.fen())
  return r.payload
}

test('both sides validate and stay in sync', () => {
  const [w, b] = pair()
  const p = play('e2', 'e4', w, b)
  assert.deepEqual(p.move, { from: 'e2', to: 'e4' })
  assert.equal(p.ply, 1)
  assert.equal(p.san, 'e4')
  play('e7', 'e5', b, w)
  assert.equal(w.ply, 2)
  assert.equal(b.view().history.join(' '), 'e4 e5')
})

test('fool\'s mate ends the game on both sides', () => {
  const [w, b] = pair()
  play('f2', 'f3', w, b)
  play('e7', 'e5', b, w)
  play('g2', 'g4', w, b)
  play('d8', 'h4', b, w)
  for (const s of [w, b]) {
    assert.equal(s.status, 'checkmate')
    assert.equal(s.winner, 'b')
  }
  assert.equal(w.localMove({ from: 'a2', to: 'a3' }).ok, false)
})

test('illegal local move is refused', () => {
  const [w] = pair()
  const r = w.localMove({ from: 'e2', to: 'e5' })
  assert.equal(r.ok, false)
  assert.equal(r.error, 'illegal move')
  assert.equal(w.ply, 0)
})

test('illegal remote move is rejected and board unchanged', () => {
  const [, b] = pair()
  const before = b.chess.fen()
  const r = b.remoteMove(W, { gameId: 'g1', ply: 1, move: { from: 'e2', to: 'e5' }, fen: 'x' })
  assert.equal(r.ok, false)
  assert.equal(r.error, 'illegal move')
  assert.equal(b.chess.fen(), before)
  assert.equal(b.view().lastRejected.reason, 'illegal move')
})

test('out-of-turn moves are rejected (local and remote)', () => {
  const [w, b] = pair()
  assert.equal(b.localMove({ from: 'e7', to: 'e5' }).error, 'not your turn')
  const r = w.remoteMove(B, { gameId: 'g1', ply: 1, move: { from: 'e7', to: 'e5' }, fen: '' })
  assert.equal(r.error, 'not your turn')
})

test('moves from a non-player or for another game are rejected', () => {
  const [, b] = pair()
  assert.equal(b.remoteMove('mallory', { gameId: 'g1', ply: 1, move: { from: 'e2', to: 'e4' } }).error, 'not a player in this game')
  assert.equal(b.remoteMove(W, { gameId: 'other', ply: 1, move: { from: 'e2', to: 'e4' } }).error, 'wrong game')
})

test('wrong ply is rejected; duplicate is ignored', () => {
  const [w, b] = pair()
  const p = play('e2', 'e4', w, b)
  const dup = b.remoteMove(W, { gameId: 'g1', ...p })
  assert.equal(dup.ignore, true)
  const skip = w.remoteMove(B, { gameId: 'g1', ply: 5, move: { from: 'e7', to: 'e5' }, fen: '' })
  assert.match(skip.error, /out of sequence/)
})

test('legal move with mismatching FEN flags a desync and blocks play', () => {
  const [, b] = pair()
  const r = b.remoteMove(W, {
    gameId: 'g1', ply: 1, move: { from: 'e2', to: 'e4' },
    fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'
  })
  assert.equal(r.desync, true)
  assert.equal(b.ply, 0)
  assert.equal(b.view().desync.reason, 'position mismatch')
  assert.match(b.localMove({ from: 'e7', to: 'e5' }).error, /desynced/)
})

test('promotion travels in the message', () => {
  const w = new ChessSession({ gameId: 'g1', white: W, black: B, selfId: W })
  const b = new ChessSession({ gameId: 'g1', white: W, black: B, selfId: B })
  const line = [['a2','a4'],['h7','h6'],['a4','a5'],['h6','h5'],['a5','a6'],['h5','h4'],['a6','b7'],['h4','h3']]
  line.forEach(([f, t], i) => (i % 2 === 0 ? play(f, t, w, b) : play(f, t, b, w)))
  const p = play('b7', 'a8', w, b, 'n')
  assert.equal(p.move.promotion, 'n')
  assert.equal(b.chess.get('a8').type, 'n')
})

test('resign ends the game with the other side winning', () => {
  const [w, b] = pair()
  assert.ok(b.resign(B).ok)
  assert.equal(b.status, 'resigned')
  assert.equal(b.winner, 'w')
  assert.equal(w.resign('mallory').ok, false)
})

test('legal move map only on my turn', () => {
  const [w, b] = pair()
  assert.equal(Object.keys(w.legalMoves()).length, 10) // 8 pawns + 2 knights
  assert.deepEqual(b.legalMoves(), {})
})
