/**
 * Magic Shop Checkers — the RULES. Pure: no server, no clock, no database, so
 * checkers.smoke.ts can play whole games on it. The table is checkers.ts.
 *
 * BOARD: 8 x 8, cell = row * 8 + col. Pieces stand on the coloured squares,
 * (col + row) odd. Blue starts on rows 5-7 and moves toward row 0; red starts
 * on rows 0-2 and moves toward row 7. Blue moves first.
 *
 * FROM THE CLIENT'S INSTRUCTION SHEETS: a piece that reaches the far row gets a
 * Magic Hat, moves both ways and has two moves in a turn (a step or a run of
 * jumps is one move); going on with a run of jumps is the player's choice; a
 * Magic Hat piece cannot do a trick, and a trick is a whole turn.
 *
 * READINGS — no surviving source settles these:
 *   - the first jump is never forced either;
 *   - a new hat ends the turn;
 *   - DRAW_TURNS turns in a row (both players counted) without a capture draw;
 *   - the trick details noted at `trickTargets` and `doTrick`.
 */

export type Side = 1 | 2;
export const BLUE: Side = 1;
export const RED: Side = 2;
export const otherSide = (side: Side): Side => (side === BLUE ? RED : BLUE);

/** Turns in a row, both players counted, without a capture: a draw. */
export const DRAW_TURNS = 50;

export interface Piece {
  id: number;
  owner: Side;
  /** It has its Magic Hat. */
  hat: boolean;
  /** The cell it stands on. */
  at: number;
  /** Optical Illusion: it cannot be jumped until it moves. */
  stuck: boolean;
  /** Disappearing Act: whoever jumps it is lost with it. */
  marked: boolean;
}

/** The piece that has already moved this turn, while the turn goes on. */
interface Act {
  id: number;
  /** The cell it started the turn on. */
  from: number;
  /** Moves used; a Magic Hat has two. */
  slots: number;
  /** The last move was a jump, so it may jump on. */
  chain: boolean;
  /** The first move was a step: stepping straight back would be no move at all. */
  stepped: boolean;
}

export interface Board {
  /** Piece id per cell, 0 = empty. */
  cells: number[];
  pieces: Map<number, Piece>;
  turn: Side;
  act: Act | null;
  /** Something was captured this turn. */
  took: boolean;
  /** Finished turns in a row without a capture. */
  quiet: number;
}

/** Where a piece may go; `over` is the piece it jumps, 0 for a step. */
export interface Move {
  to: number;
  over: number;
}

export interface MoveResult {
  id: number;
  from: number;
  to: number;
  /** The piece taken, 0 if none. */
  captured: number;
  /** It got its Magic Hat with this move. */
  crowned: boolean;
  hat: boolean;
  /** The same player goes on: another jump, or a hat's second move. */
  again: boolean;
  /** The client's line for it: 1 moved, 2 jumped, 3 jumped again. */
  text: 1 | 2 | 3;
  /** Its Optical Illusion ended with this move. */
  unstuck: boolean;
  /** It jumped a piece with a Disappearing Act and is gone too. */
  lost: boolean;
}

export function emptyBoard(): Board {
  return { cells: new Array<number>(64).fill(0), pieces: new Map(), turn: BLUE, act: null, took: false, quiet: 0 };
}

export function startCells(owner: Side): number[] {
  const cells: number[] = [];
  for (const row of owner === BLUE ? [7, 6, 5] : [0, 1, 2]) {
    for (let col = 0; col < 8; col++) if ((col + row) % 2 === 1) cells.push(row * 8 + col);
  }
  return cells;
}

/** Put a piece on an empty cell. */
export function placePiece(board: Board, id: number, owner: Side, at: number, hat = false): Piece | null {
  if (board.cells[at] || board.pieces.has(id)) return null;
  const piece: Piece = { id, owner, hat, at, stuck: false, marked: false };
  board.cells[at] = id;
  board.pieces.set(id, piece);
  return piece;
}

/** A board set up for a new game; `nextId` numbers the 24 pieces. */
export function newBoard(nextId: () => number): Board {
  const board = emptyBoard();
  for (const owner of [BLUE, RED]) for (const cell of startCells(owner)) placePiece(board, nextId(), owner, cell);
  return board;
}

const farRow = (owner: Side) => (owner === BLUE ? 0 : 7);
const EVERY_WAY: ReadonlyArray<readonly [number, number]> = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
const waysOf = (piece: Piece) =>
  piece.hat ? EVERY_WAY : EVERY_WAY.filter(([, dr]) => dr === (piece.owner === BLUE ? -1 : 1));

/** The cell `n` diagonal steps from `cell`, or -1 off the board. */
function stepFrom(cell: number, [dc, dr]: readonly [number, number], n = 1): number {
  const col = (cell % 8) + dc * n;
  const row = (cell >> 3) + dr * n;
  return col < 0 || col > 7 || row < 0 || row > 7 ? -1 : row * 8 + col;
}

function remove(board: Board, piece: Piece): void {
  board.cells[piece.at] = 0;
  board.pieces.delete(piece.id);
}

function movesOf(board: Board, piece: Piece, steps: boolean, jumps: boolean, notTo = -1): Move[] {
  const out: Move[] = [];
  for (const way of waysOf(piece)) {
    const next = stepFrom(piece.at, way);
    if (next < 0) continue;
    const there = board.pieces.get(board.cells[next]);
    if (!there) {
      if (steps && next !== notTo) out.push({ to: next, over: 0 });
      continue;
    }
    if (!jumps || there.owner === piece.owner || there.stuck) continue;
    const land = stepFrom(piece.at, way, 2);
    if (land >= 0 && !board.cells[land]) out.push({ to: land, over: there.id });
  }
  return out;
}

/** Everything the player on turn may do now, by piece. Pieces without a move are left out. */
export function legalMoves(board: Board): Map<number, Move[]> {
  const out = new Map<number, Move[]>();
  const { act } = board;
  if (act) {
    const piece = board.pieces.get(act.id);
    if (!piece) return out;
    const moves = movesOf(
      board,
      piece,
      piece.hat && act.slots < 2,
      act.chain || act.slots < 2,
      act.stepped ? act.from : -1,
    );
    if (moves.length) out.set(piece.id, moves);
    return out;
  }
  for (const piece of board.pieces.values()) {
    if (piece.owner !== board.turn) continue;
    const moves = movesOf(board, piece, true, true);
    if (moves.length) out.set(piece.id, moves);
  }
  return out;
}

function endTurn(board: Board): void {
  board.quiet = board.took ? 0 : board.quiet + 1;
  board.took = false;
  board.act = null;
  board.turn = otherSide(board.turn);
}

/** Make a move. Null, with nothing changed, when it is not allowed. */
export function makeMove(board: Board, id: number, to: number): MoveResult | null {
  const move = legalMoves(board).get(id)?.find((m) => m.to === to);
  const piece = board.pieces.get(id);
  if (!move || !piece) return null;
  const { act } = board;
  const from = piece.at;
  board.cells[from] = 0;
  board.cells[to] = id;
  piece.at = to;
  const unstuck = piece.stuck;
  piece.stuck = false;

  const victim = board.pieces.get(move.over);
  if (victim) {
    remove(board, victim);
    board.took = true;
  }
  const lost = victim?.marked ?? false;
  const wasHat = piece.hat;
  const crowned = !wasHat && !lost && to >> 3 === farRow(piece.owner);
  if (crowned) piece.hat = true;

  const text = !victim ? 1 : act?.chain ? 3 : 2;
  if (!act) board.act = { id, from, slots: 1, chain: !!victim, stepped: !victim };
  else if (victim) board.act = { ...act, slots: act.chain ? act.slots : act.slots + 1, chain: true };
  else board.act = { ...act, slots: act.slots + 1, chain: false };

  // A plain piece goes on only while it can jump again; a new hat stops there.
  let again = !crowned && (wasHat || board.act.chain) && legalMoves(board).size > 0;
  if (lost) {
    remove(board, piece);
    again = false;
  }
  // Their last piece is gone: the game is over, whatever the mover could still do.
  if (victim && countPieces(board, victim.owner) === 0) again = false;
  if (!again) endTurn(board);
  return { id, from, to, captured: victim?.id ?? 0, crowned, hat: piece.hat, again, text, unstuck, lost };
}

/* ------------------------------------------------------------------ tricks */

/** The client's trick numbers (`checkers.trick.<n>` texts, pins 2354 + n). */
export const TRICK = {
  /** Change places with an opponent's piece beside yours. */
  SLEIGHT_OF_HAND: 1,
  /** Fly over two of the opponent's pieces in a straight line, taking both. */
  LEVITATION: 2,
  /** The piece cannot be jumped until it moves. */
  OPTICAL_ILLUSION: 3,
  /** A second piece on a free square diagonally beside yours. */
  CUT_IN_TWO: 4,
  /** A hidden mark: a piece that jumps the marked one is lost with it. */
  DISAPPEARING_ACT: 5,
} as const;

/** Done on the piece itself, with no square to pick. */
export const onPieceOnly = (trick: number): boolean =>
  trick === TRICK.OPTICAL_ILLUSION || trick === TRICK.DISAPPEARING_ACT;

/**
 * Where a trick can be done now: piece -> the squares to pick from (none for
 * `onPieceOnly`). Sleight of Hand and Cut in Two work in all four diagonals,
 * Levitation only forward; a piece under an Optical Illusion can be neither
 * swapped nor flown over.
 */
export function trickTargets(board: Board, trick: number): Map<number, number[]> {
  const out = new Map<number, number[]>();
  if (board.act) return out; // a trick is a whole turn: not after a move
  for (const piece of board.pieces.values()) {
    if (piece.owner !== board.turn || piece.hat) continue;
    if (onPieceOnly(trick)) {
      if (!(trick === TRICK.OPTICAL_ILLUSION ? piece.stuck : piece.marked)) out.set(piece.id, []);
      continue;
    }
    const foeAt = (cell: number) => {
      const p = cell < 0 ? undefined : board.pieces.get(board.cells[cell]);
      return p !== undefined && p.owner !== piece.owner && !p.stuck;
    };
    const cells: number[] = [];
    for (const way of trick === TRICK.LEVITATION ? waysOf(piece) : EVERY_WAY) {
      const beside = stepFrom(piece.at, way);
      if (beside < 0) continue;
      if (trick === TRICK.SLEIGHT_OF_HAND && foeAt(beside)) cells.push(beside);
      if (trick === TRICK.CUT_IN_TWO && !board.cells[beside]) cells.push(beside);
      if (trick === TRICK.LEVITATION) {
        const land = stepFrom(piece.at, way, 3);
        if (land >= 0 && !board.cells[land] && foeAt(beside) && foeAt(stepFrom(piece.at, way, 2))) cells.push(land);
      }
    }
    if (cells.length) out.set(piece.id, cells);
  }
  return out;
}

export interface TrickResult {
  from: number;
  to: number;
  /** Sleight of Hand: the piece it changed places with. */
  swapped: number;
  captured: number[];
  /** Cut in Two: the new piece. */
  made: number;
  /** Pieces the trick put on their far row, and so into a hat. */
  crowned: number[];
  unstuck: boolean;
  /** It flew over a Disappearing Act and is gone too. */
  lost: boolean;
}

/**
 * Do a trick and end the turn. `newId` numbers the piece Cut in Two makes. Null,
 * with nothing changed, when it is not allowed there.
 */
export function doTrick(board: Board, trick: number, id: number, cell: number, newId: number): TrickResult | null {
  const cells = trickTargets(board, trick).get(id);
  const piece = board.pieces.get(id);
  if (!cells || !piece || (!onPieceOnly(trick) && !cells.includes(cell))) return null;
  if (trick === TRICK.CUT_IN_TWO && (!newId || board.pieces.has(newId))) return null;
  const from = piece.at;
  const r: TrickResult = { from, to: from, swapped: 0, captured: [], made: 0, crowned: [], unstuck: false, lost: false };
  const put = (p: Piece, at: number) => {
    board.cells[at] = p.id;
    p.at = at;
    if (!p.hat && at >> 3 === farRow(p.owner)) {
      p.hat = true;
      r.crowned.push(p.id);
    }
  };
  if (trick === TRICK.OPTICAL_ILLUSION) piece.stuck = true;
  else if (trick === TRICK.DISAPPEARING_ACT) piece.marked = true;
  else if (trick === TRICK.CUT_IN_TWO) {
    r.made = newId;
    put(placePiece(board, newId, piece.owner, cell)!, cell);
  } else {
    r.to = cell;
    r.unstuck = piece.stuck;
    piece.stuck = false;
    if (trick === TRICK.SLEIGHT_OF_HAND) {
      r.swapped = board.cells[cell];
      put(board.pieces.get(r.swapped)!, from);
      put(piece, cell);
    } else {
      const ahead = (cell - from) / 3;
      for (const at of [from + ahead, from + 2 * ahead]) {
        const victim = board.pieces.get(board.cells[at])!;
        if (victim.marked) r.lost = true;
        r.captured.push(victim.id);
        remove(board, victim);
      }
      board.took = true;
      remove(board, piece);
      if (!r.lost) {
        board.pieces.set(id, piece);
        put(piece, cell);
      }
    }
  }
  endTurn(board);
  return r;
}

/* ------------------------------------------------------------- end of turn */

/** QUIT YOUR TURN: only once the turn's piece has moved. */
export function quitTurn(board: Board): boolean {
  if (!board.act) return false;
  endTurn(board);
  return true;
}

/** Ask at the START of a turn. Null = play on; winner 0 = a draw. */
export function gameResult(board: Board): { winner: Side | 0; why: string } | null {
  const mine = countPieces(board, board.turn);
  const theirs = countPieces(board, otherSide(board.turn));
  if (!mine && !theirs) return { winner: 0, why: "no pieces left on either side" }; // a Disappearing Act took both last pieces
  if (!mine) return { winner: otherSide(board.turn), why: "no pieces left" };
  if (!theirs) return { winner: board.turn, why: "no pieces left" };
  if (legalMoves(board).size === 0) return { winner: otherSide(board.turn), why: "no move left" };
  if (board.quiet >= DRAW_TURNS) return { winner: 0, why: `no capture for ${board.quiet} turns` };
  return null;
}

/** A move for a player who ran out of time: a jump if there is one, else any. */
export function autoMove(board: Board, random: () => number = Math.random): { id: number; to: number } | null {
  const all = [...legalMoves(board)].flatMap(([id, moves]) => moves.map((m) => ({ id, to: m.to, over: m.over })));
  const jumps = all.filter((m) => m.over);
  const pool = jumps.length ? jumps : all;
  return pool[Math.floor(random() * pool.length)] ?? null;
}

export function countPieces(board: Board, owner: Side): number {
  let n = 0;
  for (const piece of board.pieces.values()) if (piece.owner === owner) n += 1;
  return n;
}
