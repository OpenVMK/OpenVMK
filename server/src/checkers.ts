/**
 * Magic Shop Checkers — the TABLE: seats, countdown, turns and clock, tricks,
 * results, levels, high scores and pin challenges. Rules: checkers-rules.ts.
 *
 * The client half is Disney's and complete: `vmk_casual` (shared by the "casual
 * games"), `vmk_casual_checkers` and `vmk_casual_interface`. `vmk_casual` loads
 * at start-up, so a challenge reaches you in any room; the other two load with
 * the Magic Shop (1108) and the checkers room (1109).
 *
 * THE WIRE (`CCasualGameManager`, game code 1 = checkers):
 *
 *   950 `gameId, action, n, n x int`  action 0 move [piece, tile], 1 give up,
 *                                     2 trick piece [trick, 1, piece], 3 quit turn
 *   951 `challengeId, challengerRef`  YES to a challenge; NO sends nothing
 *   952 play now  953 games to watch  954 high scores  955 go and watch
 *   956 who is playing a game         957 one player's details
 *
 *   2960 countdown -> 2950 start -> 2953 whose turn -> 2952 the player on turn
 *   gets their legal moves -> 950 -> 2599 moves the piece -> 2953 ... -> 2951.
 *   2952 carries every other event (`EVENT`).
 *
 * THE PIECES are room elements (1227 blue, 1228 red; states 0 plain, 2 Magic Hat,
 * 4 shrinking away). `2599 UpdateElement` hops a piece to its tile and plays the
 * move sound even where it already stands, so a picture change alone goes by
 * `2588`. ⚠ The client ignores events for a game it never heard start, and wants
 * the pieces there when it does: someone who walks in gets the pieces once their
 * room is drawn, and the game a moment later (`told`, `SYNC_MS`).
 *
 * THE SEATS are two queue lines (room-queues.ts), held until the game lets go.
 *
 * ONE ROOM, SEVERAL TABLES: the original ran many game rooms side by side. Here
 * table 1 is the room itself; a challenge opens `vmk_checkers#2` and up when the
 * others are taken, each its own occupancy bucket like the monorail's trains. It
 * is gone when its last person leaves.
 *
 * READINGS, where no source survives: the board is empty between games
 * (as in Disney's picture in the PLAY window); 2 turns in a row out of time lose
 * it, and the seat; leaving the room or the seat loses it; the challenged player
 * gets blue.
 */
import {
  BLUE,
  RED,
  TRICK,
  autoMove,
  doTrick,
  gameResult,
  legalMoves,
  makeMove,
  newBoard,
  onPieceOnly,
  otherSide,
  quitTurn,
  trickTargets,
  type Board,
  type Piece,
  type Side,
} from "./checkers-rules.js";
import { ITEM_CATEGORY, addCredits, addItems, db, getOwnedItems, getUserById, isIgnoring } from "./db.js";
import { CHECKERS_SEATS, QUEUES, leaveQueue, queueStatus, queuedIn, setStageHook, type QueueDef } from "./room-queues.js";
import { CMD, MSG, wireText, type OutgoingParam } from "./vmk-protocol.js";

export const CHECKERS_ROOM_CODE = 1109;
/** The room's geometry name, and table 1's occupancy key. */
export const CHECKERS_ROOM = "vmk_checkers";
/** The Magic Checkers Pin: yours after your first game; double-click another player's to challenge them. */
export const CHECKERS_PIN = 2354;

const GAME_CODE = 1;
/** Tile ref of board cell 0 (floor `board` in the room's layout); refs run on by row. */
const BOARD_FIRST_TILE = 237;
const PIECE_TYPE: Record<Side, number> = { 1: 1227, 2: 1228 };
/** After the seats (900000), queue markers (910000), pads (920000) and collectables (930000). */
const PIECE_REF_BASE = 940_000;
const PIECE_DIR = 1;
const STATE = { PLAIN: 0, HAT: 2, GONE: 4 } as const;

const TURN_SECONDS = 30;
/** "New Game Starts in ..." */
const COUNTDOWN_SECONDS = 5;
/** Disney's number; the game window has this many trick icons for each player. */
const MAX_TRICKS = 8;

/** The winning move is seen before the game-over window. */
const LAST_MOVE_MS = 1200;
/** The game-over window shows for 5 s; the table is free again after this. */
const END_PAUSE_MS = 7000;
const NOTICE_MS = 5500;
/** `item.1227.ani.xml` state 4: five frames, then it would start again. */
const SHRINK_MS = 450;
const SYNC_MS = 2500;
/** Levitation: the client sets its ring up from where the piece stands; it flies after that. */
const LIFT_MS = 150;
/** A piece lost to a Disappearing Act is seen to land first. */
const LOST_MS = 700;
/** Cut in Two: the client must have made the piece before it joins the game. */
const NEW_PIECE_MS = 600;
const WATCH_MS = 5000;
/** Given a seat but never reached it (the walk was cut short): the next in line gets it. */
const WALK_MS = 15_000;
/** Play Now, a challenge: the walk to the seat starts once the room is up. */
const SETTLE_MS = 1500;
const PLAY_NOW_MS = 30_000;

const MAX_TABLES = 8;
/** The challenge window counts down from 20; a YES on the last second is still on its way. */
const CHALLENGE_MS = 23_000;
/** Before the same player can be challenged again by the same player. */
const CHALLENGE_AGAIN_MS = 60_000;
/** How long a table is kept for two players on their way to it. */
const KEPT_MS = 45_000;

/**
 * Credits when your level first reaches these (wiki, "Magic Shop Checkers"). Your
 * level is how many different players you beat the last time you met.
 */
const LEVEL_CREDITS: [level: number, credits: number][] = [
  [1, 50], [3, 100], [5, 200], [10, 400], [20, 800], [50, 1000],
  [75, 1250], [100, 1500], [150, 2000], [200, 3000], [300, 4000],
];

/** `2952`'s events, as `CCheckersGameEngine.GameEvent` reads them. */
const EVENT = {
  /** `[turnGoesOn, pieces, pieces x (ref, n, n x tile)]` */
  MOVES: 1,
  /** `[ref, state]` — plays the hat's sound. */
  PIECE_STATE: 2,
  /** `[player, taken, secondsLeft, trickIcons, tricksUsed]` — one name plate. */
  PLATE: 3,
  /** MOVES, added to the ones already shown: a trick's squares. */
  MORE_MOVES: 4,
  /** `[player, trick, n, n x ref, m, m x int]` — the trick's show. */
  TRICK: 5,
  /** `[trick, 1]` — "Click on a piece to do the trick on!" */
  TRICK_PICK: 6,
  TRICK_FAILED: 7,
  NEW_PIECE: 8,
  /** `[player, ref, trick]` — the mark of a trick that lasts. */
  TRICK_ON: 9,
  TRICK_LIMIT: 12,
  IDLE_WARNING: 13,
  IDLE_OVER: 14,
  /** `[player, ref, text]` — 1 moved, 2 jumped, 3 jumped again, 4 your turn again. */
  MOVE_TEXT: 15,
  TRICK_OFF: 17,
  /** `[ref, trick]` — "Hat pieces cannot do tricks". */
  TRICK_HAT: 18,
} as const;

/** The client's own texts: all seats are taken; that game has ended. */
const ERROR_SEATS_TAKEN = 4952;
const ERROR_GAME_ENDED = 4953;

db.exec(`
  CREATE TABLE IF NOT EXISTS checkers_players (
    user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    games      INTEGER NOT NULL DEFAULT 0,
    wins       INTEGER NOT NULL DEFAULT 0,
    -- the highest level LEVEL_CREDITS has been paid for: a level can be lost and won back
    paid_level INTEGER NOT NULL DEFAULT 0
  );
  -- Who won the LATEST game of each pair of players; your level is your rows.
  CREATE TABLE IF NOT EXISTS checkers_pairs (
    low_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    high_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    winner_id INTEGER NOT NULL,
    won_at    INTEGER NOT NULL,
    PRIMARY KEY (low_id, high_id)
  );
  CREATE INDEX IF NOT EXISTS idx_checkers_pairs_winner ON checkers_pairs(winner_id);
`);

/* -------------------------------------------------------------------- host */

type Send = (msgType: number, params: OutgoingParam[], note?: string) => void;

/** Someone standing in a room. */
export interface CheckersOccupant {
  userId: number;
  tile: number;
  ghost?: boolean;
  send: Send;
}

/** A player's live connection, wherever they are. */
export interface CheckersConnection {
  send: Send;
  roomName(): string | undefined;
  ghosting(): boolean;
  refreshInventory(): void;
  checkers: {
    /** Go to this table's room (an occupancy key). */
    enterTable(table: string): void;
    /** As if they had clicked this tile. */
    walkTo(tile: number): void;
    /** Off the seat, beside the start of its line. */
    standUp(seat: QueueDef): void;
    /** Use a worn pin up, or start its recharge. False if it cannot be used now. */
    usePin(pinId: number): boolean;
    /** Why they cannot start a game now ("" = they can), for the log. */
    busy(): string;
  };
}

export interface CheckersHost {
  roomCapacity: number;
  occupants(room: string): CheckersOccupant[];
  connection(userId: number): CheckersConnection | undefined;
  look(userId: number): { sex: number; figure: number[]; slogan: string };
}

let host: CheckersHost;
export function configureCheckers(h: CheckersHost): void {
  host = h;
}

/* ------------------------------------------------------------------ tables */

type Pair = Record<Side, number>;
const SIDES: readonly Side[] = [BLUE, RED];

interface Game {
  id: number;
  players: Pair;
  levels: Pair;
  taken: Pair;
  /** Turns in a row that ran out with no move made. */
  strikes: Pair;
  tricks: Pair;
  /** The trick the player on turn has started; `piece` once they picked it. */
  armed: { trick: number; pinId: number; piece: number } | null;
  /** Who was sent this game's start, and so gets the rest. */
  told: Set<number>;
  /** The board has decided it; the last move is being shown. */
  ending: { winner: Side | 0; why: string } | null;
  deadline: number;
  timer?: NodeJS.Timeout;
}

interface Table {
  room: string;
  game: Game | null;
  /** Out from the countdown until the pause after the game is over. */
  board: Board | null;
  /** Who was sent the pieces that are out. */
  hasPieces: Set<number>;
  countdown: { players: Pair; left: number; timer?: NodeJS.Timeout } | null;
  /** The pause after a game. */
  pause?: NodeJS.Timeout;
  /** Who has sat down on each seat. */
  seated: Pair;
  /** Who is on the way to each seat, and since when. */
  walking: Record<Side, { userId: number; since: number } | null>;
  /** When each person's room was drawn. */
  drawnAt: Map<number, number>;
  watch?: NodeJS.Timeout;
}

const tables = new Map<string, Table>();
const tableOfPlayer = new Map<number, Table>();
/** Tables kept for two players who accepted a challenge. */
const kept = new Map<string, { players: Pair; timer: NodeJS.Timeout }>();
/** Players on their way to a free seat by PLAY NOW, until when. */
const playingNow = new Map<number, number>();
let lastGameId = 0;
let lastPieceRef = 0;

const tableRoom = (n: number) => (n === 1 ? CHECKERS_ROOM : `${CHECKERS_ROOM}#${n}`);
const tableNumber = (room: string) => Number(room.split("#")[1] ?? 1);
const isTable = (room: string | undefined): room is string => room?.split("#")[0] === CHECKERS_ROOM;
const seatDef = (side: Side): QueueDef => QUEUES.find((q) => q.name === CHECKERS_SEATS[side])!;
const sideOfSeat = (def: QueueDef | undefined) => SIDES.find((side) => CHECKERS_SEATS[side] === def?.name);
const sideOf = (players: Pair, userId: number): Side | 0 =>
  players[BLUE] === userId ? BLUE : players[RED] === userId ? RED : 0;
const tileOf = (cell: number) => BOARD_FIRST_TILE + cell;
const ints = (...values: number[]): OutgoingParam[] => values.map((int) => ({ int }));
const nextPieceRef = () => PIECE_REF_BASE + (lastPieceRef = (lastPieceRef % 9000) + 1);
const nameOf = (userId: number) => getUserById(userId)?.character_name ?? "?";

/** Timers run outside the connection's error handling: log, rather than take the server down. */
function guarded(what: string, fn: () => void): () => void {
  return () => {
    try {
      fn();
    } catch (err) {
      console.warn(`[checkers] ${what} failed:`, (err as Error).message);
    }
  };
}
const later = (ms: number, what: string, fn: () => void): NodeJS.Timeout => setTimeout(guarded(what, fn), ms);

function tableAt(room: string): Table {
  const there = tables.get(room);
  if (there) return there;
  const t: Table = {
    room,
    game: null,
    board: null,
    hasPieces: new Set(),
    countdown: null,
    seated: { 1: 0, 2: 0 },
    walking: { 1: null, 2: null },
    drawnAt: new Map(),
  };
  t.watch = setInterval(guarded("watch", () => watch(t)), WATCH_MS);
  tables.set(room, t);
  return t;
}

const everyTable = () => Array.from({ length: MAX_TABLES }, (_, i) => tableRoom(i + 1));
/** The tables there are now: the room itself, and the extra ones in use. */
const openTables = () => everyTable().filter((r) => r === CHECKERS_ROOM || kept.has(r) || host.occupants(r).length > 0);

function sendTo(userId: number, type: number, params: OutgoingParam[], note?: string): void {
  host.connection(userId)?.send(type, params, note);
}
function alertTo(userId: number, text: string): void {
  sendTo(userId, MSG.ADMIN_MESSAGE, [{ str: wireText(text) }, { int: 3 }], "AdminMessage (checkers)");
}
/** To everyone who was told about the game. */
function sendGame(t: Table, g: Game, type: number, params: OutgoingParam[], note?: string): void {
  for (const o of host.occupants(t.room)) if (g.told.has(o.userId)) o.send(type, params, note);
}
/** To everyone who was sent the pieces. */
function sendPieces(t: Table, type: number, params: OutgoingParam[], note?: string): void {
  for (const o of host.occupants(t.room)) if (t.hasPieces.has(o.userId)) o.send(type, params, note);
}
function eventTo(g: Game, userId: number, event: number, args: number[], note?: string): void {
  sendTo(userId, MSG.TURN_GAME_EVENT, ints(g.id, event, ...args), note);
}
function eventToAll(t: Table, g: Game, event: number, args: number[], note?: string): void {
  sendGame(t, g, MSG.TURN_GAME_EVENT, ints(g.id, event, ...args), note);
}

/* ------------------------------------------------------------------ pieces */

const stateOf = (p: { hat: boolean }) => (p.hat ? STATE.HAT : STATE.PLAIN);

/** `2586` for pieces: furniture whose params are `[dir, state]`. */
function createPieces(pieces: Piece[]): OutgoingParam[] {
  return ints(
    pieces.length,
    ...pieces.flatMap((p) => [p.id, PIECE_TYPE[p.owner], 1, tileOf(p.at), 0, 2, PIECE_DIR, stateOf(p)]),
  );
}

function givePieces(t: Table, o: CheckersOccupant): void {
  if (!t.board || t.hasPieces.has(o.userId)) return;
  t.hasPieces.add(o.userId);
  o.send(MSG.CREATE_ELEMENTS, createPieces([...t.board.pieces.values()]), "CreateElements (checkers pieces)");
}

function setBoard(t: Table): void {
  clearBoard(t);
  t.board = newBoard(nextPieceRef);
  for (const o of host.occupants(t.room)) if (t.drawnAt.has(o.userId)) givePieces(t, o);
}

function clearBoard(t: Table): void {
  for (const id of t.board?.pieces.keys() ?? []) sendPieces(t, MSG.REMOVE_ELEMENT, ints(id));
  t.board = null;
  t.hasPieces.clear();
}

/** Hop a piece to its tile. */
function hopPiece(t: Table, p: { id: number; at: number; hat: boolean }): void {
  const params = ints(p.id, 1, tileOf(p.at), 0, 2, PIECE_DIR, stateOf(p));
  sendPieces(t, MSG.UPDATE_ELEMENT, params, `UpdateElement (checkers piece ${p.id} -> cell ${p.at})`);
}

/** Shrink a taken piece away, then remove it, for the people who had it. */
function takePiece(t: Table, id: number, wait = 0): void {
  const saw = new Set(t.hasPieces);
  const tell = (type: number, params: OutgoingParam[]) => {
    for (const o of host.occupants(t.room)) if (saw.has(o.userId)) o.send(type, params);
  };
  const shrink = () => tell(MSG.ELEMENT_STATE, ints(id, STATE.GONE));
  if (wait) later(wait, "shrinking a piece", shrink);
  else shrink();
  later(wait + SHRINK_MS, "removing a piece", () => tell(MSG.REMOVE_ELEMENT, ints(id)));
}

/* ------------------------------------------------------------------- seats */

/** Who sits on a seat now: walked all the way to it, still holds it, and is not a ghost. */
function sitter(t: Table, side: Side): number {
  const userId = t.seated[side];
  if (!userId) return 0;
  const seat = seatDef(side);
  const holds = queueStatus(t.room, seat).performer === userId;
  const here = host.occupants(t.room).find((o) => o.userId === userId);
  if (holds && here?.tile === seat.stage && !here.ghost) return userId;
  t.seated[side] = 0;
  if (holds) leaveQueue(t.room, userId); // moved by staff, or gone ghost
  return 0;
}

for (const side of SIDES) {
  setStageHook(CHECKERS_SEATS[side], (room, userId) => {
    if (!isTable(room)) return; // a guest room built on the same layout has no game
    const t = tableAt(room);
    t.seated[side] = userId;
    checkStart(t);
  });
}

/** Every few seconds: free a seat nobody reached, start what can start, tidy an empty table. */
function watch(t: Table): void {
  for (const side of SIDES) {
    const walker = queueStatus(t.room, seatDef(side)).performer;
    const since = t.walking[side];
    if (!walker || t.seated[side] === walker) t.walking[side] = null;
    else if (since?.userId !== walker) t.walking[side] = { userId: walker, since: Date.now() };
    else if (Date.now() - since.since >= WALK_MS) {
      t.walking[side] = null;
      leaveQueue(t.room, walker);
    }
  }
  if (!tidy(t)) checkStart(t);
}

function tidy(t: Table): boolean {
  if (host.occupants(t.room).length > 0 || t.game || t.countdown || t.pause) return false;
  clearInterval(t.watch);
  if (tables.get(t.room) === t) tables.delete(t.room);
  return true;
}

/** A click on the board also arrives as a walk: the game's business, and nobody walks there. */
export function isCheckersBoard(room: string | undefined, tile: number): boolean {
  return isTable(room) && tile >= BOARD_FIRST_TILE && tile < BOARD_FIRST_TILE + 64;
}

/** In a game there is no standing up: GIVE UP is the way out. */
export function checkersSeatLocked(userId: number): boolean {
  return tableOfPlayer.has(userId);
}

/** They got up from a seat themselves. */
export function checkersSeatLeft(room: string, userId: number): void {
  const t = tables.get(room);
  for (const side of SIDES) if (t?.seated[side] === userId) t.seated[side] = 0;
}

/** Why this player may not join this queue, to tell them, or "". Any other queue: "". */
export function checkersSeatRefusal(room: string, userId: number, def: QueueDef, ghosting: boolean): string {
  const side = sideOfSeat(def);
  if (!side) return "";
  // The other player's client must be able to see them.
  if (ghosting) return "You can't play Magic Shop Checkers as a ghost. Type /ghost to show yourself first.";
  const held = kept.get(room);
  if (!held || held.players[side] === userId) return "";
  return sideOf(held.players, userId)
    ? `Your seat for this game is the ${side === BLUE ? "red" : "blue"} one.`
    : "This table is being kept for two players. You can watch them, or play after their game.";
}

/* ------------------------------------------------------------------- start */

function stopCountdown(t: Table, cancelled: boolean): void {
  const c = t.countdown;
  if (!c) return;
  clearInterval(c.timer);
  t.countdown = null;
  if (!cancelled) return;
  for (const side of SIDES) sendTo(c.players[side], MSG.NEXT_GAME_CANCELED, ints(GAME_CODE), "NextGameCanceled (checkers)");
  clearBoard(t);
}

/** Two players seated and nothing going on: set the board up and count down. */
function checkStart(t: Table): void {
  if (t.game || t.countdown || t.pause) return;
  const players: Pair = { 1: sitter(t, BLUE), 2: sitter(t, RED) };
  if (!players[BLUE] || !players[RED]) return;
  setBoard(t); // now, so every client has its pieces by the time the game starts
  const c: NonNullable<Table["countdown"]> = { players, left: COUNTDOWN_SECONDS };
  const tick = () => {
    if (t.countdown !== c) return;
    if (SIDES.some((side) => sitter(t, side) !== players[side])) {
      stopCountdown(t, true);
      checkStart(t);
    } else if (c.left <= 0) {
      stopCountdown(t, false);
      begin(t, players);
    } else {
      for (const side of SIDES) {
        sendTo(players[side], MSG.NEXT_GAME_STARTING, ints(GAME_CODE, c.left), `NextGameStarting ${c.left} (checkers)`);
      }
      c.left -= 1;
    }
  };
  t.countdown = c;
  c.timer = setInterval(guarded("countdown", tick), 1000);
  tick();
}

function startParams(g: Game, isNew: boolean): OutgoingParam[] {
  return ints(
    GAME_CODE, g.id, 2,
    g.players[BLUE], g.levels[BLUE], 0, // 0 blue, 1 red
    g.players[RED], g.levels[RED], 1,
    MAX_TRICKS, TURN_SECONDS, isNew ? 1 : 0,
  );
}

function begin(t: Table, players: Pair): void {
  letGo(t.room);
  const g: Game = {
    id: ++lastGameId, // never reused: the client keeps every game it was told about
    players,
    levels: { 1: levelOf(players[BLUE]), 2: levelOf(players[RED]) },
    taken: { 1: 0, 2: 0 },
    strikes: { 1: 0, 2: 0 },
    tricks: { 1: 0, 2: 0 },
    armed: null,
    told: new Set(),
    ending: null,
    deadline: 0,
  };
  t.game = g;
  for (const side of SIDES) tableOfPlayer.set(players[side], t);
  console.log(`[checkers] ${t.room}: game ${g.id}, blue ${players[BLUE]} v red ${players[RED]}`);
  for (const o of host.occupants(t.room)) {
    const drawn = t.drawnAt.get(o.userId);
    if (sideOf(players, o.userId) || (drawn !== undefined && Date.now() - drawn >= SYNC_MS)) {
      g.told.add(o.userId);
      o.send(MSG.TURN_GAME_START, startParams(g, true), `TurnBasedGameStart ${g.id}`);
    } else if (drawn !== undefined) tellLater(t, g, o.userId);
  }
  g.timer = setInterval(guarded("clock", () => tickGame(t, g)), 1000);
  beginTurn(t, g);
}

/** Bring someone who has just walked in up to date. */
function tellLater(t: Table, g: Game, userId: number): void {
  later(SYNC_MS, "telling a watcher", () => {
    if (t.game !== g || g.told.has(userId) || !host.occupants(t.room).some((o) => o.userId === userId)) return;
    g.told.add(userId);
    sendTo(userId, MSG.TURN_GAME_START, startParams(g, false), `TurnBasedGameStart ${g.id} (came in during it)`);
    if (!g.ending) sendTo(userId, MSG.TURN_GAME_NEXT_TURN, ints(g.id, g.players[t.board!.turn]));
    for (const p of t.board!.pieces.values()) {
      if (p.stuck) eventTo(g, userId, EVENT.TRICK_ON, [g.players[p.owner], p.id, TRICK.OPTICAL_ILLUSION]);
    }
  });
}

/** Their room is drawn: the pieces if they are out, the game if one is on, the walk to a seat if they came to play. */
export function checkersRoomReady(room: string, userId: number): void {
  const toPlay = (playingNow.get(userId) ?? 0) > Date.now();
  playingNow.delete(userId);
  if (!isTable(room)) return;
  const t = tableAt(room);
  t.drawnAt.set(userId, Date.now());
  const o = host.occupants(room).find((x) => x.userId === userId);
  if (o) givePieces(t, o);
  if (t.game) tellLater(t, t.game, userId);

  if (!toPlay && !kept.has(room)) return;
  later(SETTLE_MS, "walking to a seat", () => {
    const conn = host.connection(userId);
    if (conn?.roomName() !== room || conn.ghosting() || queuedIn(room, userId)) return;
    const held = kept.get(room);
    const side = held ? sideOf(held.players, userId) : toPlay ? freeSeat(room) : 0;
    if (side) conn.checkers.walkTo(seatDef(side).line[0]);
  });
}

/** They are out of the room: changed room, disconnected, booted. */
export function checkersRoomLeft(room: string, userId: number): void {
  const t = tables.get(room);
  if (!t) return;
  t.drawnAt.delete(userId);
  t.hasPieces.delete(userId);
  checkersSeatLeft(room, userId);
  if (t.countdown && sideOf(t.countdown.players, userId)) stopCountdown(t, true);
  const g = t.game;
  const side = g ? sideOf(g.players, userId) : 0;
  if (g && side) {
    if (g.ending) finish(t, g.ending.winner, g.ending.why);
    else finish(t, otherSide(side), "left the room");
  } else g?.told.delete(userId);
  tidy(t);
}

/* -------------------------------------------------------------------- play */

function beginTurn(t: Table, g: Game): void {
  g.armed = null;
  const result = gameResult(t.board!);
  if (result) {
    g.ending = result;
    // Nobody's turn follows, so nothing else would take the last mover's squares away.
    for (const side of SIDES) eventTo(g, g.players[side], EVENT.MOVES, [0, 0]);
    later(LAST_MOVE_MS, "game over", () => {
      if (t.game === g) finish(t, result.winner, result.why);
    });
    return;
  }
  const player = g.players[t.board!.turn];
  sendGame(t, g, MSG.TURN_GAME_NEXT_TURN, ints(g.id, player), `NextTurn ${player}`);
  offerMoves(t, g, true);
}

const squares = (options: Map<number, number[]>) =>
  [...options].flatMap(([id, cells]) => [id, cells.length, ...cells.map(tileOf)]);

/** Tell the player on turn, and only them, what they may do. */
function offerMoves(t: Table, g: Game, newClock: boolean): void {
  const board = t.board!;
  const options = new Map([...legalMoves(board)].map(([id, moves]) => [id, moves.map((m) => m.to)]));
  const args = [board.act ? 1 : 0, options.size, ...squares(options)];
  eventTo(g, g.players[board.turn], EVENT.MOVES, args, `Checkers moves for ${options.size} piece(s)`);
  if (newClock) g.deadline = Date.now() + TURN_SECONDS * 1000;
  sendPlates(t, g);
}

/** The two name plates: pieces taken, clock, trick icons. Only the players' window has them. */
function sendPlates(t: Table, g: Game): void {
  const left = Math.max(0, Math.min(TURN_SECONDS, Math.ceil((g.deadline - Date.now()) / 1000)));
  for (const side of SIDES) {
    const plate = [g.players[side], g.taken[side], side === t.board!.turn ? left : TURN_SECONDS, MAX_TRICKS, g.tricks[side]];
    for (const to of SIDES) eventTo(g, g.players[to], EVENT.PLATE, plate);
  }
}

function tickGame(t: Table, g: Game): void {
  if (t.game !== g || g.ending) return;
  for (const side of SIDES) {
    if (sitter(t, side) !== g.players[side]) return finish(t, otherSide(side), "left the seat");
  }
  if (Date.now() >= g.deadline) outOfTime(t, g);
  else sendPlates(t, g);
}

/**
 * Out of time (Disney's text: "the computer will move for you"). Part-way through
 * a turn the rest of it is skipped; with no move made the game moves and warns
 * them, and a second such turn in a row loses.
 */
function outOfTime(t: Table, g: Game): void {
  const board = t.board!;
  const side = board.turn;
  g.armed = null; // a trick started and not done keeps its pin
  if (quitTurn(board)) return beginTurn(t, g);
  g.strikes[side] += 1;
  if (g.strikes[side] >= 2) return finish(t, otherSide(side), "did not move for two turns", side);
  eventTo(g, g.players[side], EVENT.IDLE_WARNING, [g.players[side]], "Checkers idle warning");
  const move = autoMove(board);
  if (move) play(t, g, move.id, move.to);
}

/** The player did something: the idle warning, if there was one, goes away. */
function notIdle(g: Game, side: Side): void {
  if (g.strikes[side]) eventTo(g, g.players[side], EVENT.IDLE_OVER, [g.players[side]]);
  g.strikes[side] = 0;
}

/** Make a move the rules allow, for the player on turn. */
function play(t: Table, g: Game, pieceId: number, cell: number): void {
  const board = t.board!;
  const side = board.turn;
  const userId = g.players[side];
  const r = makeMove(board, pieceId, cell);
  if (!r) return;
  hopPiece(t, { id: r.id, at: r.to, hat: r.hat });
  if (r.captured) {
    g.taken[side] += 1;
    takePiece(t, r.captured);
  }
  if (r.unstuck) eventToAll(t, g, EVENT.TRICK_OFF, [r.id, TRICK.OPTICAL_ILLUSION]);
  if (r.lost) loseTrapped(t, g, side, r.id);
  if (r.crowned) eventToAll(t, g, EVENT.PIECE_STATE, [r.id, STATE.HAT]);

  // ⚠ ORDER. The client writes this line ("Opponent jumped!") and "Your turn!"
  // into the same text, so the later one stays. Whoever is on turn next gets the
  // line FIRST and ends up reading "Your turn!"; everyone else gets it after the
  // turn change and keeps reading the move.
  const next = r.again || gameResult(board) ? 0 : g.players[board.turn];
  const told = host.occupants(t.room).filter((o) => g.told.has(o.userId));
  const say = (o: CheckersOccupant) => {
    const text = r.again && o.userId === userId ? 4 : r.text;
    o.send(MSG.TURN_GAME_EVENT, ints(g.id, EVENT.MOVE_TEXT, userId, r.id, text));
  };
  told.filter((o) => o.userId === next).forEach(say);
  if (r.again) {
    // Their turn, again: this is also what clears the squares of the last move.
    sendGame(t, g, MSG.TURN_GAME_NEXT_TURN, ints(g.id, userId), `NextTurn ${userId} (goes on)`);
    offerMoves(t, g, true);
  } else beginTurn(t, g);
  told.filter((o) => o.userId !== next).forEach(say);
}

/** A piece jumped a Disappearing Act and goes too; the trick plays on it, so everyone sees why. */
function loseTrapped(t: Table, g: Game, side: Side, id: number): void {
  const trapper = otherSide(side);
  g.taken[trapper] += 1;
  eventToAll(t, g, EVENT.TRICK, [g.players[trapper], TRICK.DISAPPEARING_ACT, 1, id, 0]);
  takePiece(t, id, LOST_MS);
}

/** `950`. Returns why it was refused, for the log, or "". */
function gameAction(userId: number, gameId: number, action: number, args: number[]): string {
  const t = tableOfPlayer.get(userId);
  const g = t?.game;
  if (!t || !g || g.id !== gameId || g.ending) return "no such game";
  const board = t.board!;
  const side = sideOf(g.players, userId) as Side;
  if (action === 1) {
    finish(t, otherSide(side), "gave up");
    return "";
  }
  if (board.turn !== side) return "not your turn";
  if (action === 0) {
    const cell = (args[1] ?? -1) - BOARD_FIRST_TILE;
    if (g.armed) {
      if (playTrick(t, g, args[0], cell)) return "";
      offerTrick(t, g);
      return "the trick cannot be done there";
    }
    if (!legalMoves(board).get(args[0])?.some((m) => m.to === cell)) {
      offerMoves(t, g, false); // back in step with the board; the clock runs on
      return "not a legal move";
    }
    notIdle(g, side);
    play(t, g, args[0], cell);
    return "";
  }
  if (action === 2) {
    if (g.armed?.trick === args[0]) return pickTrickPiece(t, g, args[2]);
    trickFailed(g, side, args[0] ?? 0);
    return "that trick was not started";
  }
  if (action === 3) {
    if (g.armed) dropTrick(t, g); // out of the trick, not out of the turn
    else if (quitTurn(board)) {
      notIdle(g, side);
      beginTurn(t, g);
    } else return "nothing to quit";
    return "";
  }
  return "unknown action";
}

/* ------------------------------------------------------------------ tricks */

function trickFailed(g: Game, side: Side, trick: number): void {
  eventTo(g, g.players[side], EVENT.TRICK_FAILED, [trick], `Checkers trick ${trick} failed`);
}

/** Show where the started trick can go, with the client's own stars, and ask for a piece. */
function offerTrick(t: Table, g: Game): void {
  const { trick } = g.armed!;
  const userId = g.players[t.board!.turn];
  const targets = trickTargets(t.board!, trick);
  eventTo(g, userId, EVENT.MOVES, [1, 0]); // the ordinary moves go away
  eventTo(g, userId, EVENT.MORE_MOVES, [1, targets.size, ...squares(targets)]);
  eventTo(g, userId, EVENT.TRICK_PICK, [trick, 1], `Checkers trick ${trick}: pick a piece`);
}

/** Back to the ordinary moves; the clock runs on and the pin is kept. */
function dropTrick(t: Table, g: Game): void {
  if (!g.armed) return;
  g.armed = null;
  const userId = g.players[t.board!.turn];
  sendTo(userId, MSG.TURN_GAME_NEXT_TURN, ints(g.id, userId)); // "Your turn again" over "Click on a piece ..."
  offerMoves(t, g, false);
}

/**
 * A trick pin was used, from the magic menu or by its word. ⚠ The pin is spent
 * when the trick is DONE (`playTrick`), not here: the player still has to pick a
 * piece, and may back out or run out of time.
 */
export function castCheckersTrick(userId: number, trick: number, pinId: number): boolean {
  const t = tableOfPlayer.get(userId);
  const g = t?.game;
  if (!t || !g || g.ending) return false;
  const side = sideOf(g.players, userId) as Side;
  if (t.board!.turn !== side || t.board!.act) {
    trickFailed(g, side, trick);
    return false;
  }
  if (g.tricks[side] >= MAX_TRICKS) {
    eventTo(g, userId, EVENT.TRICK_LIMIT, [MAX_TRICKS]);
    return false;
  }
  if (!trickTargets(t.board!, trick).size) {
    dropTrick(t, g);
    trickFailed(g, side, trick);
    return false;
  }
  g.armed = { trick, pinId, piece: 0 };
  offerTrick(t, g);
  return true;
}

/** They clicked a piece for the trick they started. Returns why not, for the log, or "". */
function pickTrickPiece(t: Table, g: Game, id: number): string {
  const board = t.board!;
  const side = board.turn;
  const { trick, piece } = g.armed!;
  const clicked = board.pieces.get(id);
  const targets = trickTargets(board, trick);
  // Sleight of Hand: their own piece first, then the opponent's.
  if (trick === TRICK.SLEIGHT_OF_HAND && clicked && targets.get(piece)?.includes(clicked.at)) {
    playTrick(t, g, piece, clicked.at);
    return "";
  }
  if (clicked?.hat && clicked.owner === side) {
    offerTrick(t, g);
    eventTo(g, g.players[side], EVENT.TRICK_HAT, [id, trick]);
    return "a Magic Hat piece cannot do tricks";
  }
  if (!targets.has(id)) {
    dropTrick(t, g);
    trickFailed(g, side, trick);
    return "the trick cannot be done on that piece";
  }
  if (onPieceOnly(trick)) playTrick(t, g, id, -1);
  else g.armed!.piece = id; // its squares are marked; the next click is one of them
  return "";
}

/** Do the started trick. False when it cannot go there. */
function playTrick(t: Table, g: Game, id: number, cell: number): boolean {
  const board = t.board!;
  const side = board.turn;
  const userId = g.players[side];
  const { trick, pinId } = g.armed!;
  const cells = trickTargets(board, trick).get(id);
  if (!cells || (!onPieceOnly(trick) && !cells.includes(cell))) return false;
  if (!host.connection(userId)?.checkers.usePin(pinId)) {
    dropTrick(t, g); // taken off meanwhile, or recharging
    trickFailed(g, side, trick);
    return true;
  }
  const r = doTrick(board, trick, id, cell, nextPieceRef())!;
  g.armed = null;
  g.tricks[side] += 1;
  notIdle(g, side);
  console.log(`[checkers] ${t.room}: game ${g.id}, user ${userId} does trick ${trick}`);

  // The show: the picture, the sound, and the pin on that player's side. Where a
  // Disappearing Act went is its player's secret; the others see one was done.
  const params = trick === TRICK.LEVITATION ? [tileOf(r.to)] : [];
  const secret = trick === TRICK.DISAPPEARING_ACT;
  for (const o of host.occupants(t.room)) {
    if (!g.told.has(o.userId)) continue;
    const shown = secret && o.userId !== userId ? [] : [id];
    o.send(
      MSG.TURN_GAME_EVENT,
      ints(g.id, EVENT.TRICK, userId, trick, shown.length, ...shown, params.length, ...params),
      `Checkers trick ${trick}`,
    );
  }
  if (secret) eventTo(g, userId, EVENT.TRICK_ON, [userId, id, trick]);
  if (trick === TRICK.OPTICAL_ILLUSION) eventToAll(t, g, EVENT.TRICK_ON, [userId, id, trick]);
  if (r.unstuck) eventToAll(t, g, EVENT.TRICK_OFF, [id, TRICK.OPTICAL_ILLUSION]);
  if (r.swapped) for (const p of [id, r.swapped]) hopPiece(t, board.pieces.get(p)!);
  if (r.captured.length) {
    const flier = { id, at: r.to, hat: board.pieces.get(id)?.hat ?? false };
    later(LIFT_MS, "levitation", () => hopPiece(t, flier));
    g.taken[side] += r.captured.length;
    for (const gone of r.captured) takePiece(t, gone, LIFT_MS);
    if (r.lost) loseTrapped(t, g, side, id);
  }
  if (r.made) addCutPiece(t, g, side, r.made);
  for (const hat of r.crowned) if (hat !== r.made) eventToAll(t, g, EVENT.PIECE_STATE, [hat, STATE.HAT]);
  beginTurn(t, g);
  return true;
}

/** Cut in Two's new piece: made in the room now, part of the game once the clients have it. */
function addCutPiece(t: Table, g: Game, side: Side, id: number): void {
  sendPieces(t, MSG.CREATE_ELEMENTS, createPieces([t.board!.pieces.get(id)!]), `CreateElements (checkers piece ${id})`);
  later(NEW_PIECE_MS, "adding a piece", () => {
    if (t.game !== g || !t.board!.pieces.has(id)) return;
    eventToAll(t, g, EVENT.NEW_PIECE, [id]);
    // Joining empties its list of squares: tell its player again if they are already on turn.
    if (t.board!.turn !== side || g.ending) return;
    if (g.armed) offerTrick(t, g);
    else offerMoves(t, g, false);
  });
}

/* ----------------------------------------------------------------- results */

/** The game is over. `idle`: the side that lost it by not moving. */
function finish(t: Table, winner: Side | 0, why: string, idle?: Side): void {
  const g = t.game;
  if (!g) return;
  t.game = null;
  clearInterval(g.timer);
  for (const side of SIDES) tableOfPlayer.delete(g.players[side]);
  console.log(`[checkers] ${t.room}: game ${g.id} over, ${winner ? `${g.players[winner]} wins` : "a draw"} (${why})`);
  sendGame(t, g, MSG.TURN_GAME_END, ints(g.id, winner ? g.players[winner] : 0), `TurnBasedGameEnd ${g.id}`);
  guarded("saving a result", () => record(g, winner))();
  // "Players currently playing will only be allowed to play once if there are
  // players waiting" (Disney's instructions for the game): otherwise they keep their seats for another game.
  // Someone who stopped moving gives theirs up, or the games would go on without them.
  for (const side of SIDES) {
    const userId = g.players[side];
    if (sitter(t, side) !== userId) continue;
    if (side !== idle && !queueStatus(t.room, seatDef(side)).waiting.length) continue;
    t.seated[side] = 0;
    host.connection(userId)?.checkers.standUp(seatDef(side));
    leaveQueue(t.room, userId);
  }
  t.pause = later(END_PAUSE_MS, "clearing the board", () => {
    t.pause = undefined;
    clearBoard(t);
    if (!tidy(t)) checkStart(t);
  });
}

function levelOf(userId: number): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM checkers_pairs WHERE winner_id = ?").get(userId) as { n: number };
  return Number(row.n);
}

/** Save a game that counts, and pay what it earned. */
function record(g: Game, winner: Side | 0): void {
  const { 1: blue, 2: red } = g.players;
  const after: (() => void)[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    if (winner) {
      db.prepare(
        `INSERT INTO checkers_pairs (low_id, high_id, winner_id, won_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (low_id, high_id) DO UPDATE SET winner_id = excluded.winner_id, won_at = excluded.won_at`,
      ).run(Math.min(blue, red), Math.max(blue, red), g.players[winner], Date.now());
    }
    for (const side of SIDES) after.push(reward(g.players[side], side === winner));
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  for (const tell of after) tell();
}

/** Count the game for one player. Returns what to tell them once it is saved. */
function reward(userId: number, won: boolean): () => void {
  db.prepare("INSERT OR IGNORE INTO checkers_players (user_id) VALUES (?)").run(userId);
  const before = db.prepare("SELECT games, paid_level FROM checkers_players WHERE user_id = ?").get(userId) as {
    games: number;
    paid_level: number;
  };
  const level = levelOf(userId);
  const due = LEVEL_CREDITS.filter(([at]) => at > before.paid_level && at <= level);
  const credits = due.reduce((sum, [, c]) => sum + c, 0);
  db.prepare(
    "UPDATE checkers_players SET games = games + 1, wins = wins + ?, paid_level = MAX(paid_level, ?) WHERE user_id = ?",
  ).run(won ? 1 : 0, level, userId);

  const notes: string[] = [];
  const pin = before.games === 0 && !getOwnedItems(userId, ITEM_CATEGORY.pins).some((i) => i.typeCode === CHECKERS_PIN);
  if (pin) {
    addItems(userId, [CHECKERS_PIN], ITEM_CATEGORY.pins);
    notes.push("You played your first game of Magic Shop Checkers! The Magic Checkers Pin is now in your pins.");
  }
  if (credits) {
    addCredits(userId, credits, `Magic Shop Checkers (level ${level})`);
    notes.push(`You reached Magic Shop Checkers level ${due[due.length - 1][0]} and earned ${credits} credits!`);
  }
  return () => {
    if (pin) host.connection(userId)?.refreshInventory();
    if (credits) {
      sendTo(userId, MSG.RECEIVE_CREDITS, ints(getUserById(userId)?.credits ?? 0), `ReceiveCredits (checkers, +${credits})`);
    }
    if (notes.length) later(NOTICE_MS, "notice", () => alertTo(userId, notes.join("\r\r")));
  };
}

/** `2957`: the top levels, whoever got there first ahead. `[ref, name, level]` each. */
function highScores(first: number, last: number): OutgoingParam[] {
  const offset = Math.max(0, (first || 1) - 1);
  const rows = db
    .prepare(
      `SELECT p.winner_id AS id, COUNT(*) AS level, u.character_name AS name
       FROM checkers_pairs p JOIN users u ON u.id = p.winner_id
       GROUP BY p.winner_id ORDER BY level DESC, MAX(p.won_at), p.winner_id LIMIT ? OFFSET ?`,
    )
    .all(Math.max(1, Math.min(50, (last || 20) - offset)), offset) as { id: number; level: number; name: string | null }[];
  return [
    ...ints(GAME_CODE, rows.length),
    ...rows.flatMap((r) => [{ int: Number(r.id) }, { str: wireText(r.name ?? "?") }, { int: Number(r.level) }]),
  ];
}

/* -------------------------------------------------------- the shop windows */

/** A seat with nobody on it or waiting for it, or 0. */
function freeSeat(room: string): Side | 0 {
  if (kept.has(room) || tables.get(room)?.game) return 0;
  const free = SIDES.find((side) => {
    const line = queueStatus(room, seatDef(side));
    return !line.performer && line.waiting.length === 0;
  });
  return free ?? 0;
}

const hasRoomFor = (room: string, coming: number) => host.occupants(room).length + coming <= host.roomCapacity;

/** `[name, sex, signature, 12 x figure]`, as the detail windows read a player. */
function lookParams(userId: number): OutgoingParam[] {
  const look = host.look(userId);
  const figure = [...look.figure, ...new Array<number>(12).fill(-1)].slice(0, 12);
  return [{ str: wireText(nameOf(userId)) }, { int: look.sex }, { str: wireText(look.slogan) }, ...ints(...figure)];
}

/** `2956`: the WATCH tab, `[table, 2, (name, level) x 2]` each. */
function gamesList(): OutgoingParam[] {
  const params: OutgoingParam[] = [];
  let count = 0;
  for (const { room, game } of tables.values()) {
    if (!game) continue;
    count++;
    params.push(...ints(tableNumber(room), 2));
    for (const side of SIDES) params.push({ str: wireText(nameOf(game.players[side])) }, { int: game.levels[side] });
  }
  return [...ints(GAME_CODE, count), ...params];
}

/** The client's casual-game commands, 950-957. */
export function checkersCommand(userId: number, command: number, args: number[]): void {
  const conn = host.connection(userId);
  if (!conn) return;
  const error = (code: number) => conn.send(MSG.GENERIC_ERROR, ints(code), `GenericError ${code} (checkers)`);

  if (command === CMD.TURN_GAME_ACTION) {
    const [gameId = 0, action = -1, count = 0, ...rest] = args;
    const refused = gameAction(userId, gameId, action, rest.slice(0, count));
    if (refused) console.log(`[checkers] user ${userId}: action ${action} refused, ${refused}`);
    return;
  }
  if (command === CMD.ACCEPT_CHALLENGE) {
    const sorry = acceptChallenge(userId, args[0], args[1]);
    if (sorry) alertTo(userId, sorry);
    return;
  }
  if (args[0] !== GAME_CODE) return;

  if (command === CMD.PLAY_NOW) {
    if (tableOfPlayer.has(userId) || conn.checkers.busy()) return;
    const here = conn.roomName();
    const order = [...(isTable(here) ? [here] : []), ...openTables()];
    const room = order.find((r) => freeSeat(r) && (r === here || hasRoomFor(r, 1)));
    if (!room) return error(ERROR_SEATS_TAKEN);
    if (room !== here) {
      playingNow.set(userId, Date.now() + PLAY_NOW_MS);
      conn.checkers.enterTable(room);
    } else if (!queuedIn(room, userId)) conn.checkers.walkTo(seatDef(freeSeat(room) as Side).line[0]);
    return;
  }
  if (command === CMD.GET_ONGOING_GAMES) {
    conn.send(MSG.CURRENT_GAMES_LIST, gamesList(), "CurrentGamesList (checkers)");
    return;
  }
  if (command === CMD.GET_CASUAL_HIGH_SCORES) {
    conn.send(MSG.CASUAL_HIGH_SCORES, highScores(args[1], args[2]), "HighScoreList (checkers)");
    return;
  }
  if (command === CMD.WATCH_GAME || command === CMD.GET_GAME_DETAILS) {
    const t = tables.get(tableRoom(args[1] ?? 0));
    if (!t?.game) return error(ERROR_GAME_ENDED);
    if (command === CMD.GET_GAME_DETAILS) {
      const { id, players } = t.game;
      const params = [...ints(GAME_CODE, id, 2), ...lookParams(players[BLUE]), ...lookParams(players[RED])];
      conn.send(MSG.GAME_DETAILS, params, "GameDetails (checkers)");
    } else if (!tableOfPlayer.has(userId) && !conn.checkers.busy() && conn.roomName() !== t.room && hasRoomFor(t.room, 1)) {
      conn.checkers.enterTable(t.room);
    }
    return;
  }
  if (command === CMD.GET_PLAYER_DETAILS) {
    // Only people the windows can list: anyone else's look is not theirs to ask for.
    const id = args[1] ?? 0;
    const known = tableOfPlayer.has(id) || db.prepare("SELECT 1 FROM checkers_players WHERE user_id = ?").get(id);
    if (known) conn.send(MSG.PLAYER_DETAILS, [...ints(GAME_CODE), ...lookParams(id)], "PlayerDetails (checkers)");
  }
}

/* -------------------------------------------------------------- challenges */

/**
 * Double-click another player's Magic Checkers Pin to challenge them (wiki). They
 * get Disney's window (2954, 20 s); on YES both are brought to a table kept for
 * them. NO sends nothing, so the challenger hears when the time is up.
 */
interface Challenge {
  id: number;
  from: number;
  to: number;
}
const challenges = new Map<number, Challenge>();
/** "from:to" -> when they were last asked. */
const challengedAt = new Map<string, number>();
let lastChallengeId = 0;

/** A kept table is no longer kept. */
function letGo(room: string): void {
  clearTimeout(kept.get(room)?.timer);
  kept.delete(room);
}

/** Why this player cannot start a game now, for the log, or "". */
function notFree(userId: number): string {
  const conn = host.connection(userId);
  if (!conn) return "offline";
  if (tableOfPlayer.has(userId)) return "in a game";
  if ([...tables.values()].some((t) => t.countdown && sideOf(t.countdown.players, userId))) return "about to play";
  if ([...kept.values()].some((k) => sideOf(k.players, userId))) return "on the way to a game";
  return conn.ghosting() ? "a ghost" : conn.checkers.busy();
}

/** Send a challenge. */
export function challengeToCheckers(from: number, to: number): void {
  const refuse = (text: string) => alertTo(from, text);
  const name = nameOf(to);
  const room = host.connection(from)?.roomName();
  const there = room ? host.occupants(room).find((o) => o.userId === to) : undefined;
  if (!there || there.ghost) return;
  if (notFree(from)) return refuse("You can't challenge anyone to Magic Shop Checkers right now.");
  const open = [...challenges.values()];
  if (open.some((c) => c.from === from)) return refuse("You have already sent a challenge. Wait for the answer first.");
  const why =
    notFree(to) ||
    (isIgnoring(to, from) ? "ignoring them" : "") ||
    (open.some((c) => c.to === to || c.from === to) ? "has a challenge open" : "");
  if (why) {
    console.log(`[checkers] challenge ${from} -> ${to} refused: ${why}`);
    return refuse(`${name} can't play Magic Shop Checkers right now.`); // never why: they may be ignoring you
  }
  const now = Date.now();
  for (const [key, at] of challengedAt) if (now - at >= CHALLENGE_AGAIN_MS) challengedAt.delete(key);
  if (challengedAt.has(`${from}:${to}`)) return refuse(`You challenged ${name} a moment ago. Wait a minute before you ask again.`);
  challengedAt.set(`${from}:${to}`, now);

  const c: Challenge = { id: ++lastChallengeId, from, to };
  challenges.set(c.id, c);
  sendTo(to, MSG.CHALLENGE, ints(c.id, from, levelOf(from)), `Challenge ${c.id} from ${from} (checkers)`);
  sendTo(from, MSG.CHALLENGE_SENT, ints(GAME_CODE, to), `ChallengeSent to ${to} (checkers)`);
  later(CHALLENGE_MS, "challenge", () => {
    if (challenges.delete(c.id)) alertTo(from, `${name} did not accept your challenge.`);
  });
}

/** A table with nobody on its seats or in its lines but these two: where they are first, then any, then a new one. */
function tableFor(a: number, b: number): string | undefined {
  const theirs = [a, b].map((id) => host.connection(id)?.roomName()).filter(isTable);
  return [...theirs, ...everyTable()].find((room) => {
    const t = tables.get(room);
    if (t?.game || t?.countdown || kept.has(room)) return false;
    const coming = [a, b].filter((id) => host.connection(id)?.roomName() !== room).length;
    if (!hasRoomFor(room, coming)) return false;
    return SIDES.every((side) => {
      const { performer, waiting } = queueStatus(room, seatDef(side));
      return [performer, ...waiting].every((id) => !id || id === a || id === b);
    });
  });
}

/** YES. Returns what to tell the player who said it when there is no game after all, or "". */
function acceptChallenge(userId: number, id: number, from: number): string {
  const c = challenges.get(id);
  if (!c || c.to !== userId || c.from !== from) return "That challenge is over.";
  challenges.delete(id);
  if (notFree(from)) return `${nameOf(from)} can't play any more.`;
  if (notFree(userId)) {
    alertTo(from, `${nameOf(userId)} can't play right now.`);
    return "You can't start a game of Magic Shop Checkers right now.";
  }
  const room = tableFor(from, userId);
  if (!room) {
    const full = "Every Magic Shop Checkers table is taken right now. Please try again later.";
    alertTo(from, full);
    return full;
  }
  // The challenged player gets blue, and so the first move; whoever already sits here keeps their seat.
  const sits = (who: number, side: Side) => queueStatus(room, seatDef(side)).performer === who;
  const players: Pair = sits(from, BLUE) || sits(userId, RED) ? { 1: from, 2: userId } : { 1: userId, 2: from };
  const timer = later(KEPT_MS, "keeping a table", () => {
    kept.delete(room);
    for (const side of SIDES) {
      alertTo(players[side], "Your Magic Shop Checkers game did not start in time, so the table is free again.");
    }
  });
  kept.set(room, { players, timer });
  console.log(`[checkers] challenge ${id} accepted: ${room}, blue ${players[BLUE]}, red ${players[RED]}`);
  for (const side of SIDES) {
    const conn = host.connection(players[side])!;
    const seat = seatDef(side);
    if (conn.roomName() !== room) conn.checkers.enterTable(room); // `checkersRoomReady` walks them on
    else if (queuedIn(room, players[side])?.def !== seat) conn.checkers.walkTo(seat.line[0]);
  }
  return "";
}
