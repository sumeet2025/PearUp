/*
 * Two-player chess session — no host authority.
 *
 * Each peer keeps its own chess.js instance and independently validates
 * every move (its own and the opponent's). A move travels as a small message:
 *
 *   { ply, move: { from, to, promotion? }, fen, san }
 *
 * `ply` is the 1-based half-move number this move creates and `fen` is the
 * position *after* the move. The receiver checks: right game, sender owns the
 * side to move, ply is the next one, the move is legal, and the resulting FEN
 * matches. Anything else is rejected; a legal move that leads to a different
 * FEN means the two boards disagree and the session is flagged as desynced.
 */
import { Chess } from 'chess.js'

const COLOR_NAME = { w: 'white', b: 'black' }

export class ChessSession {
  constructor ({ gameId, white, black, selfId }) {
    if (!gameId || !white || !black || white === black) throw new Error('invalid chess session')
    this.gameId = gameId
    this.white = white
    this.black = black
    this.selfId = selfId
    this.chess = new Chess()
    this.ply = 0
    this.status = 'active' // active | checkmate | stalemate | draw | resigned
    this.winner = null // 'w' | 'b' | null
    this.resignedBy = null
    this.desync = null // { reason, ply, ... }
    this.lastRejected = null // last remote move we refused { reason, ply }
    this.lastMove = null // { from, to }
  }

  get myColor () {
    if (this.selfId === this.white) return 'w'
    if (this.selfId === this.black) return 'b'
    return null
  }

  colorOf (peerId) {
    if (peerId === this.white) return 'w'
    if (peerId === this.black) return 'b'
    return null
  }

  playerToMove () {
    return this.chess.turn() === 'w' ? this.white : this.black
  }

  opponentOf (peerId) {
    return peerId === this.white ? this.black : peerId === this.black ? this.white : null
  }

  // Validate + apply a move by `byId`. Returns { ok, error?, desync?, san? }.
  _apply (byId, move, expect = null) {
    if (this.status !== 'active') return { ok: false, error: 'game is over' }
    if (this.desync) return { ok: false, error: 'game is desynced — start a new game' }
    if (!this.colorOf(byId)) return { ok: false, error: 'not a player in this game' }
    if (byId !== this.playerToMove()) return { ok: false, error: 'not your turn' }
    if (!move || typeof move.from !== 'string' || typeof move.to !== 'string') {
      return { ok: false, error: 'malformed move' }
    }
    if (expect && expect.ply !== this.ply + 1) {
      return { ok: false, error: `out of sequence (got ply ${expect.ply}, expected ${this.ply + 1})` }
    }
    const m = { from: move.from, to: move.to }
    if (move.promotion) m.promotion = String(move.promotion).toLowerCase()
    let result
    try {
      result = this.chess.move(m)
    } catch {
      result = null
    }
    if (!result) return { ok: false, error: 'illegal move' }

    if (expect && typeof expect.fen === 'string' && expect.fen !== this.chess.fen()) {
      const ours = this.chess.fen()
      this.chess.undo()
      this.desync = { reason: 'position mismatch', ply: this.ply + 1, ours, theirs: expect.fen }
      return { ok: false, error: 'position mismatch (desync)', desync: true }
    }

    this.ply++
    this.lastMove = { from: result.from, to: result.to }
    this._updateStatus()
    return { ok: true, san: result.san, promotion: result.promotion }
  }

  _updateStatus () {
    const c = this.chess
    if (c.isCheckmate()) {
      this.status = 'checkmate'
      this.winner = c.turn() === 'w' ? 'b' : 'w'
    } else if (c.isStalemate()) {
      this.status = 'stalemate'
    } else if (c.isDraw()) {
      this.status = 'draw'
    }
  }

  // Our own move. On success returns the wire payload to send.
  localMove (move) {
    const r = this._apply(this.selfId, move)
    if (!r.ok) return r
    const payload = {
      ply: this.ply,
      move: { from: move.from, to: move.to, ...(r.promotion ? { promotion: r.promotion } : {}) },
      fen: this.chess.fen(),
      san: r.san
    }
    return { ok: true, payload }
  }

  // Opponent's move as received on the wire.
  remoteMove (senderId, msg) {
    if (!msg || msg.gameId !== this.gameId) return { ok: false, error: 'wrong game' }
    if (Number.isInteger(msg.ply) && msg.ply <= this.ply && this.status === 'active') {
      return { ok: false, error: 'duplicate or stale move', ignore: true }
    }
    const r = this._apply(senderId, msg.move, { ply: msg.ply, fen: msg.fen })
    if (!r.ok && !r.ignore) this.lastRejected = { reason: r.error, ply: msg.ply }
    return r
  }

  // Opponent told us our move was rejected on their side.
  peerRejected (reason, ply) {
    this.desync = { reason: 'opponent rejected move: ' + reason, ply }
  }

  resign (byId) {
    const color = this.colorOf(byId)
    if (!color) return { ok: false, error: 'not a player in this game' }
    if (this.status !== 'active') return { ok: false, error: 'game is over' }
    this.status = 'resigned'
    this.resignedBy = color
    this.winner = color === 'w' ? 'b' : 'w'
    return { ok: true }
  }

  // Legal moves for us right now: { e2: [{ to: 'e4' }, ...], ... }
  legalMoves () {
    const out = {}
    if (this.status !== 'active' || this.desync || this.selfId !== this.playerToMove()) return out
    for (const m of this.chess.moves({ verbose: true })) {
      ;(out[m.from] = out[m.from] || []).push({ to: m.to, ...(m.promotion ? { promotion: m.promotion } : {}) })
    }
    return out
  }

  view () {
    const board = this.chess.board().map((row) => row.map((sq) => (sq ? sq.color + sq.type : null)))
    return {
      gameId: this.gameId,
      white: this.white,
      black: this.black,
      myColor: this.myColor,
      turn: this.chess.turn(),
      myTurn: this.status === 'active' && !this.desync && this.selfId === this.playerToMove(),
      ply: this.ply,
      fen: this.chess.fen(),
      board, // rank 8 first, file a first; 'wp', 'bk', … or null
      history: this.chess.history(),
      inCheck: this.chess.inCheck(),
      status: this.status,
      winner: this.winner,
      winnerName: this.winner ? COLOR_NAME[this.winner] : null,
      resignedBy: this.resignedBy,
      lastMove: this.lastMove,
      desync: this.desync,
      lastRejected: this.lastRejected,
      legal: this.legalMoves()
    }
  }
}
