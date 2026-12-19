/**
 * Smoke test for Magic Shop Checkers. Run: npx tsx server/src/checkers.smoke.ts
 *
 * The rules are tested on their own. The table runs for real — the real queue
 * lines, a throwaway database — with fake players and a fake clock, so a game
 * that takes minutes takes none.
 */
import { mock } from "node:test";
import type { Board, Side } from "./checkers-rules.js";
import type { CheckersConnection, CheckersOccupant } from "./checkers.js";
import type { OutgoingParam } from "./vmk-protocol.js";

// Anchored to this file, not to the cwd; see db.smoke.ts.
const { dirname, join } = await import("node:path");
const { fileURLToPath } = await import("node:url");
process.env.VMK_DB = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "data", "smoke-checkers.db");
const { existsSync, mkdirSync, unlinkSync } = await import("node:fs");
mkdirSync(dirname(process.env.VMK_DB), { recursive: true });
if (existsSync(process.env.VMK_DB)) unlinkSync(process.env.VMK_DB);

const { db, loginOrCreate, setCharacter, getUserById, getOwnedItems, addIgnore } = await import("./db.js");
const rules = await import("./checkers-rules.js");
const { BLUE, RED, TRICK, DRAW_TURNS, countPieces, doTrick, emptyBoard, gameResult, legalMoves, makeMove, newBoard, placePiece, quitTurn, trickTargets } = rules;
const checkers = await import("./checkers.js");
const { QUEUES, blockedByQueues, joinQueue, leaveQueue, queueStatus } = await import("./room-queues.js");
const { CMD, MSG } = await import("./vmk-protocol.js");

let failures = 0;
const check = (label: string, ok: boolean, detail: unknown = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"}  ${label}${ok || detail === "" ? "" : `  — ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/* ------------------------------------------------------------------- rules */

const cell = (col: number, row: number) => row * 8 + col;
/** A board from `[id, owner, col, row, hat?]`. */
function board(pieces: [number, Side, number, number, boolean?][], turn: Side = BLUE): Board {
  const b = emptyBoard();
  for (const [id, owner, col, row, hat] of pieces) placePiece(b, id, owner, cell(col, row), hat);
  b.turn = turn;
  return b;
}
const to = (b: Board, id: number) => (legalMoves(b).get(id) ?? []).map((m) => m.to).sort((x, y) => x - y);

{
  let id = 0;
  const b = newBoard(() => ++id);
  check("12 pieces each, blue first", countPieces(b, BLUE) === 12 && countPieces(b, RED) === 12 && b.turn === BLUE);
  check("blue opens with 7 moves", [...legalMoves(b).values()].flat().length === 7);
}
{
  const b = board([[1, BLUE, 2, 5], [2, RED, 3, 4], [3, RED, 5, 2], [4, RED, 0, 1]]);
  check("a step or a jump: a jump is not forced", same(to(b, 1), [cell(4, 3), cell(1, 4)].sort((x, y) => x - y)), to(b, 1));
  check("a move that is not legal changes nothing", makeMove(b, 1, cell(3, 4)) === null && b.pieces.get(1)!.at === cell(2, 5));
  const first = makeMove(b, 1, cell(4, 3))!;
  check("a jump takes the piece and may go on", first.captured === 2 && first.again && first.text === 2 && b.turn === BLUE);
  check("only the jumping piece goes on, only by jumping", same([...legalMoves(b)].map(([p, m]) => [p, m.length]), [[1, 1]]));
  const second = makeMove(b, 1, cell(6, 1))!;
  check("the second jump ends the turn", second.captured === 3 && !second.again && second.text === 3 && b.turn === RED);
}
{
  const b = board([[1, BLUE, 2, 5], [2, RED, 3, 4], [3, RED, 5, 2]]);
  check("nothing to quit before a move", !quitTurn(b));
  makeMove(b, 1, cell(4, 3));
  check("a run of jumps can be left", quitTurn(b) && b.turn === RED);
}
{
  const b = board([[1, BLUE, 1, 2], [2, RED, 2, 1], [3, RED, 5, 2]]);
  const r = makeMove(b, 1, cell(3, 0))!;
  check("the far row gives a hat and ends the turn", r.crowned && r.hat && !r.again && b.turn === RED);
  makeMove(b, 3, cell(6, 3));
  const step = makeMove(b, 1, cell(2, 1))!;
  check("a hat steps backward and has a second move", step.again && b.turn === BLUE);
  check("but not straight back", !to(b, 1).includes(cell(3, 0)));
  check("two moves and no more", makeMove(b, 1, cell(1, 2))!.again === false);
}
{
  const b = board([[1, BLUE, 0, 5, true], [2, RED, 7, 2, true]]);
  for (let i = 0; i < DRAW_TURNS; i++) {
    const [id, [move]] = [...legalMoves(b)][0];
    makeMove(b, id, move.to);
    quitTurn(b);
  }
  check(`${DRAW_TURNS} quiet turns draw`, gameResult(b)?.winner === 0);
  check("no pieces left loses", gameResult(board([[1, BLUE, 0, 5]], RED))?.winner === BLUE);
  check("blocked in loses", gameResult(board([[1, BLUE, 0, 7], [2, RED, 1, 6], [3, RED, 2, 5]]))?.winner === RED);
}
{
  const b = board([[1, BLUE, 2, 5], [2, RED, 3, 4], [3, BLUE, 0, 7], [4, RED, 7, 0]]);
  const r = doTrick(b, TRICK.SLEIGHT_OF_HAND, 1, cell(3, 4), 0)!;
  check("Sleight of Hand changes places", r.swapped === 2 && b.pieces.get(1)!.at === cell(3, 4) && b.pieces.get(2)!.at === cell(2, 5) && b.turn === RED);
}
{
  const b = board([[1, BLUE, 1, 6], [2, RED, 2, 5], [3, RED, 3, 4], [4, RED, 7, 0]]);
  const r = doTrick(b, TRICK.LEVITATION, 1, cell(4, 3), 0)!;
  check("Levitation takes two", same(r.captured, [2, 3]) && countPieces(b, RED) === 1 && b.pieces.get(1)!.at === cell(4, 3));
}
{
  const b = board([[1, BLUE, 2, 5], [2, RED, 3, 4], [3, BLUE, 6, 7]]);
  doTrick(b, TRICK.OPTICAL_ILLUSION, 1, -1, 0);
  check("Optical Illusion: it cannot be jumped", !legalMoves(b).get(2)!.some((m) => m.over));
  makeMove(b, 2, cell(4, 5));
  check("until it moves", makeMove(b, 1, cell(1, 4))!.unstuck && !b.pieces.get(1)!.stuck);
}
{
  const b = board([[1, BLUE, 2, 5], [4, RED, 7, 0]]);
  const r = doTrick(b, TRICK.CUT_IN_TWO, 1, cell(3, 6), 9)!;
  check("Cut in Two makes a piece", r.made === 9 && countPieces(b, BLUE) === 2 && b.pieces.get(9)!.at === cell(3, 6));
}
{
  const b = board([[1, BLUE, 2, 5], [2, RED, 3, 4], [3, BLUE, 6, 7], [4, RED, 7, 0]]);
  doTrick(b, TRICK.DISAPPEARING_ACT, 1, -1, 0);
  const r = makeMove(b, 2, cell(1, 6))!;
  check("Disappearing Act takes the jumper too", r.lost && r.captured === 1 && !b.pieces.has(2));
}
{
  const b = board([[1, BLUE, 2, 5, true], [2, RED, 3, 4]]);
  check("a hat does no tricks", [1, 2, 3, 4, 5].every((t) => trickTargets(b, t).size === 0));
}
{
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  let sound = true;
  for (let game = 0; game < 300; game++) {
    let id = 0;
    const b = newBoard(() => ++id);
    for (let n = 0; n < 4000 && !(b.act === null && gameResult(b)); n++) {
      const trick = 1 + Math.floor(random() * 5);
      const [piece, cells] = [...trickTargets(b, trick)][0] ?? [];
      if (piece && random() < 0.05) doTrick(b, trick, piece, cells![0] ?? -1, ++id);
      else {
        const move = rules.autoMove(b, random);
        if (!move || !makeMove(b, move.id, move.to)) sound = false;
      }
      if ([...b.pieces.values()].some((p) => b.cells[p.at] !== p.id) || b.cells.filter(Boolean).length !== b.pieces.size) sound = false;
    }
    if (!gameResult(b)) sound = false;
  }
  check("300 random games with tricks end, board and pieces always agreeing", sound);
}

/* ------------------------------------------------------------------- table */

mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_800_000_000_000 });
const quiet = console.log;
/** Run the clock on, without the server's own log lines. */
const wait = (ms: number) => {
  console.log = () => {};
  for (let left = ms; left > 0; left -= 50) mock.timers.tick(Math.min(50, left));
  console.log = quiet;
};

const ROOM = checkers.CHECKERS_ROOM;
const TRICK_PINS = { used: [] as number[], none: false };
interface Player {
  id: number;
  got: { type: number; args: (number | string)[] }[];
  conn: CheckersConnection;
  ghost: boolean;
  busy: string;
  /** Their walk to the seat is cut short. */
  stuck: boolean;
}
const players = new Map<number, Player>();
const rooms = new Map<string, Map<number, CheckersOccupant>>();

function leave(p: Player): void {
  const room = p.conn.roomName();
  if (!room) return;
  rooms.get(room)!.delete(p.id);
  checkers.checkersRoomLeft(room, p.id);
  leaveQueue(room, p.id);
}
function enter(p: Player, room: string): void {
  leave(p);
  if (!rooms.has(room)) rooms.set(room, new Map());
  rooms.get(room)!.set(p.id, { userId: p.id, tile: 100, get ghost() { return p.ghost; }, send: p.conn.send });
  setTimeout(() => {
    if (p.conn.roomName() === room) checkers.checkersRoomReady(room, p.id);
  }, 500);
}
/** A click on a seat's line, as mus-server handles it. */
function click(p: Player, tile: number): void {
  const room = p.conn.roomName()!;
  const def = QUEUES.find((q) => q.room === ROOM && q.line.includes(tile));
  if (!def || checkers.checkersSeatRefusal(room, p.id, def, p.ghost)) return;
  const here = rooms.get(room)!.get(p.id)!;
  here.tile = tile;
  joinQueue(room, def, {
    userId: p.id,
    walk: (tiles, done) => {
      if (p.stuck) return;
      if (tiles.length) here.tile = tiles[tiles.length - 1];
      setTimeout(() => done?.(), 300 * tiles.length);
    },
    glide: () => {},
    leaveBy: () => {},
  });
}
let made = 0;
function player(): Player {
  const name = `Checker${++made}`;
  const { user } = loginOrCreate(name, "a-test-password")!;
  setCharacter(user.id, name, "{}");
  const p: Player = { id: user.id, got: [], ghost: false, busy: "", stuck: false, conn: null! };
  p.conn = {
    send: (type, params: OutgoingParam[]) => {
      p.got.push({ type, args: params.map((x) => ("int" in x ? x.int : "str" in x ? x.str : "?")) as (number | string)[] });
    },
    roomName: () => [...rooms].find(([, here]) => here.has(p.id))?.[0],
    ghosting: () => p.ghost,
    refreshInventory: () => {},
    checkers: {
      enterTable: (table) => enter(p, table),
      walkTo: (tile) => click(p, tile),
      standUp: (seat) => { rooms.get(p.conn.roomName()!)!.get(p.id)!.tile = seat.line[0]; },
      usePin: (pin) => !TRICK_PINS.none && TRICK_PINS.used.push(pin) > 0,
      busy: () => p.busy,
    },
  };
  players.set(p.id, p);
  return p;
}
checkers.configureCheckers({
  roomCapacity: 25,
  occupants: (room) => [...(rooms.get(room)?.values() ?? [])],
  connection: (id) => players.get(id)?.conn,
  look: () => ({ sex: 1, figure: [5, 6], slogan: "hi" }),
});

const BLUE_LINE = 105;
const RED_LINE = 43;
const last = (p: Player, type: number, event?: number) =>
  p.got.filter((m) => m.type === type && (event === undefined || m.args[1] === event)).at(-1)?.args;
const command = (p: Player, cmd: number, ...args: number[]) => checkers.checkersCommand(p.id, cmd, args);
const gameId = (p: Player) => Number(last(p, MSG.TURN_GAME_START)?.[1] ?? 0);
const act = (p: Player, action: number, ...args: number[]) => command(p, CMD.TURN_GAME_ACTION, gameId(p), action, args.length, ...args);
/** `ref -> tiles`, from the last list of moves (event 1) or trick squares (4) they were sent. */
function offered(p: Player, event = 1): Map<number, number[]> {
  const args = (last(p, MSG.TURN_GAME_EVENT, event) ?? []).map(Number);
  const out = new Map<number, number[]>();
  for (let at = 4, n = args[3] ?? 0; n > 0; n--) {
    out.set(args[at], args.slice(at + 2, at + 2 + args[at + 1]));
    at += 2 + args[at + 1];
  }
  return out;
}
const texts = (p: Player) => p.got.filter((m) => m.type === MSG.ADMIN_MESSAGE).map((m) => String(m.args[0]));
/** Two players in the room, seated, their game begun. */
function startGame(room = ROOM): [Player, Player] {
  const pair: [Player, Player] = [player(), player()];
  for (const p of pair) enter(p, room);
  wait(3000);
  click(pair[0], BLUE_LINE);
  click(pair[1], RED_LINE);
  wait(8000);
  return pair;
}
const performer = (seat: string) => queueStatus(ROOM, QUEUES.find((q) => q.name === `Checkers ${seat} seat`)!).performer;
function empty(...who: Player[]): void {
  for (const p of who) leave(p);
  wait(15_000);
}
/** Play on with whatever the server offers, until the game is over or `turns` moves are made. */
function playOn(a: Player, b: Player, moves: number): void {
  for (let i = 0; i < moves && !last(a, MSG.TURN_GAME_END); i++) {
    const p = last(a, MSG.TURN_GAME_NEXT_TURN)![1] === a.id ? a : b;
    const options = [...offered(p)].flatMap(([ref, tiles]) => tiles.map((tile) => [ref, tile]));
    if (!options.length) { wait(2000); continue; }
    const [ref, tile] = options[i % options.length];
    act(p, 0, ref, tile);
    wait(1000);
  }
}

{
  const [a, b, w] = [player(), player(), player()];
  for (const p of [a, b, w]) enter(p, ROOM);
  wait(3000);
  click(a, BLUE_LINE);
  wait(6000);
  check("one seated: nothing starts", !a.got.length, a.got);
  click(b, RED_LINE);
  wait(2500);
  check("two seated: the pieces come out, and a countdown", last(w, MSG.CREATE_ELEMENTS)?.[0] === 24 && a.got.some((m) => m.type === MSG.NEXT_GAME_STARTING));
  check("only the players see the countdown", !last(w, MSG.NEXT_GAME_STARTING));
  wait(6000);
  check("the game starts: blue, red, 8 tricks, 30 seconds, new", same(last(a, MSG.TURN_GAME_START)?.slice(2), [2, a.id, 0, 0, b.id, 0, 1, 8, 30, 1]), last(a, MSG.TURN_GAME_START));
  check("the watcher hears it too", gameId(w) === gameId(a));
  check("blue is offered 4 pieces, red and the watcher nothing", offered(a).size === 4 && !offered(b).size && !offered(w).size);
  check("a click on the board is no walk", checkers.isCheckersBoard(ROOM, 237) && checkers.isCheckersBoard(`${ROOM}#2`, 300) && !checkers.isCheckersBoard(ROOM, 301));

  const [[ref, [tile]]] = [...offered(a)];
  act(b, 0, ref, tile);
  act(w, 0, ref, tile);
  act(a, 0, ref, 237);
  check("wrong player, watcher, wrong square: nothing moves", !last(w, MSG.UPDATE_ELEMENT) && last(a, MSG.TURN_GAME_NEXT_TURN)?.[1] === a.id);
  const from = b.got.length;
  act(a, 0, ref, tile);
  check("a move: everyone sees the piece go", [a, b, w].every((p) => same(last(p, MSG.UPDATE_ELEMENT), [ref, 1, tile, 0, 2, 1, 0])));
  check("red's turn", last(b, MSG.TURN_GAME_NEXT_TURN)?.[1] === b.id && offered(b).size === 4);
  const order = b.got.slice(from).filter((m) => m.type === MSG.TURN_GAME_NEXT_TURN || m.args[1] === 15).map((m) => m.type);
  check("red reads the move's line first, then Your turn", same(order, [MSG.TURN_GAME_EVENT, MSG.TURN_GAME_NEXT_TURN]), order);

  const late = player();
  enter(late, ROOM);
  wait(1000);
  check("someone who walks in gets the pieces, not yet the game", last(late, MSG.CREATE_ELEMENTS)?.[0] === 24 && !gameId(late));
  wait(3000);
  check("then the game, as one already going", last(late, MSG.TURN_GAME_START)?.at(-1) === 0);

  command(w, CMD.GET_ONGOING_GAMES, 1);
  check("WATCH lists it", same(last(w, MSG.CURRENT_GAMES_LIST), [1, 1, 1, 2, "Checker1", 0, "Checker2", 0]), last(w, MSG.CURRENT_GAMES_LIST));
  command(w, CMD.GET_GAME_DETAILS, 1, 1);
  check("and who is playing", last(w, MSG.GAME_DETAILS)?.length === 3 + 2 * 15);

  click(w, BLUE_LINE);
  wait(2000);
  act(b, 1);
  check("Give Up: the other wins", [a, b, w, late].every((p) => last(p, MSG.TURN_GAME_END)?.[1] === a.id));
  check("blue has someone waiting and gets up; red keeps the seat", rooms.get(ROOM)!.get(a.id)!.tile === BLUE_LINE && performer("blue") !== a.id && performer("red") === b.id);
  wait(8000);
  check("the board is cleared", w.got.filter((m) => m.type === MSG.REMOVE_ELEMENT).length === 24);
  check("a game given up counts: a win, and the pin for both", [a, b].every((p) => getOwnedItems(p.id).some((i) => i.typeCode === 2354)) && /level 1/.test(texts(a).join()));
  empty(a, b, w, late);
}
{
  const [a, b] = startGame();
  const credits = getUserById(a.id)!.credits;
  playOn(a, b, 14);
  check("(a game under way)", !last(a, MSG.TURN_GAME_END));
  leave(b);
  check("leaving the room loses", last(a, MSG.TURN_GAME_END)?.[1] === a.id);
  wait(6000);
  check("the pin for both after a first game", [a, b].every((p) => getOwnedItems(p.id).some((i) => i.typeCode === 2354)));
  check("level 1 pays 50 credits", getUserById(a.id)!.credits === credits + 50 && last(a, MSG.RECEIVE_CREDITS)?.[0] === credits + 50);
  command(a, CMD.GET_CASUAL_HIGH_SCORES, 1, 1, 20);
  check("and the high scores have it", same(last(a, MSG.CASUAL_HIGH_SCORES)?.slice(-3), [a.id, getUserById(a.id)!.character_name, 1]), last(a, MSG.CASUAL_HIGH_SCORES));

  wait(8000);
  check("with nobody waiting the winner keeps the seat", performer("blue") === a.id);
  for (const p of [a, b]) enter(p, ROOM);
  wait(5000);
  a.got = [];
  b.got = [];
  click(b, BLUE_LINE);
  click(a, RED_LINE);
  wait(9000);
  check("levels are shown at the start", last(a, MSG.TURN_GAME_START)?.[4] === 0 && last(a, MSG.TURN_GAME_START)?.[7] === 1);
  playOn(b, a, 14);
  leave(a);
  wait(6000);
  const level = (p: Player) => Number((db.prepare("SELECT COUNT(*) AS n FROM checkers_pairs WHERE winner_id = ?").get(p.id) as { n: number }).n);
  check("the point for a pair goes to its latest winner", level(b) === 1 && level(a) === 0);
  empty(a, b);
}
{
  const [a, b] = startGame();
  const first = gameId(a);
  act(b, 1);
  wait(16_000);
  check("nobody waiting: both keep their seats for another game", gameId(a) > first && gameId(b) === gameId(a));
  empty(a, b);
}
{
  let ended = 0;
  for (let i = 0; i < 4; i++) {
    const [a, b] = startGame();
    playOn(a, b, 600);
    if (last(a, MSG.TURN_GAME_END) && same(last(a, MSG.TURN_GAME_END), last(b, MSG.TURN_GAME_END))) ended++;
    empty(a, b);
  }
  check("whole games with only the moves the server offers", ended === 4, ended);
}
{
  const [a, b] = startGame();
  wait(31_000);
  check("out of time: a warning, and the game moves for you", !!last(a, MSG.TURN_GAME_EVENT, 13) && last(b, MSG.TURN_GAME_NEXT_TURN)?.[1] === b.id);
  const [[ref, [tile]]] = [...offered(b)];
  act(b, 0, ref, tile);
  wait(32_000);
  check("twice in a row loses, and the seat too", last(b, MSG.TURN_GAME_END)?.[1] === b.id && performer("blue") !== a.id && performer("red") === b.id);
  empty(a, b);
}
{
  const [a, b] = startGame();
  const pins = TRICK_PINS.used;
  check("no trick out of turn", !checkers.castCheckersTrick(b.id, TRICK.CUT_IN_TWO, 71) && !!last(b, MSG.TURN_GAME_EVENT, 7));
  check("nowhere to do it: refused", !checkers.castCheckersTrick(a.id, TRICK.LEVITATION, 70));
  check("Cut in Two starts", checkers.castCheckersTrick(a.id, TRICK.CUT_IN_TWO, 70) && offered(a, 4).size > 0 && pins.length === 0);
  act(a, 3);
  check("Quit drops the trick, not the turn, and keeps the pin", last(a, MSG.TURN_GAME_NEXT_TURN)?.[1] === a.id && offered(a).size === 4 && pins.length === 0);
  checkers.castCheckersTrick(a.id, TRICK.CUT_IN_TWO, 70);
  const [[ref, [tile]]] = [...offered(a, 4)];
  act(a, 2, TRICK.CUT_IN_TWO, 1, ref);
  act(a, 0, ref, tile);
  wait(1000);
  check("done: the pin is used, everyone gets the new piece, red's turn", same(pins, [70]) && last(b, MSG.CREATE_ELEMENTS)?.[0] === 1 && !!last(b, MSG.TURN_GAME_EVENT, 8) && last(b, MSG.TURN_GAME_NEXT_TURN)?.[1] === b.id);
  checkers.castCheckersTrick(b.id, TRICK.DISAPPEARING_ACT, 71);
  const [mark] = offered(b, 4).keys();
  act(b, 2, TRICK.DISAPPEARING_ACT, 1, mark);
  check("a Disappearing Act's piece is its player's secret", last(b, MSG.TURN_GAME_EVENT, 9)?.[3] === mark && !last(a, MSG.TURN_GAME_EVENT, 9) && same(last(a, MSG.TURN_GAME_EVENT, 5)?.slice(2), [b.id, 5, 0, 0]));
  TRICK_PINS.none = true;
  checkers.castCheckersTrick(a.id, TRICK.OPTICAL_ILLUSION, 70);
  act(a, 2, TRICK.OPTICAL_ILLUSION, 1, [...offered(a, 4).keys()][0]);
  check("no pin, no trick", last(a, MSG.TURN_GAME_NEXT_TURN)?.[1] === a.id && !!last(a, MSG.TURN_GAME_EVENT, 7));
  TRICK_PINS.none = false;
  empty(a, b);
}
{
  const [a, b] = [player(), player()];
  for (const p of [a, b]) enter(p, ROOM);
  a.ghost = true;
  wait(1000);
  click(a, BLUE_LINE);
  wait(3000);
  const blue = QUEUES.find((q) => q.name === "Checkers blue seat")!;
  check("a ghost takes no seat", !queueStatus(ROOM, blue).performer && checkers.checkersSeatRefusal(ROOM, a.id, blue, true) !== "");
  a.ghost = false;
  a.stuck = true;
  click(a, BLUE_LINE);
  click(b, BLUE_LINE);
  wait(25_000);
  check("a seat nobody reached goes to the next in line", queueStatus(ROOM, blue).performer === b.id);
  empty(a, b);
  check("the lines are no floor to walk on", blockedByQueues(ROOM).includes(127) && !blockedByQueues(ROOM).includes(BLUE_LINE));
}
{
  const [a, b] = startGame();
  const [c, d] = [player(), player()];
  for (const p of [c, d]) enter(p, "emporium");
  wait(1000);
  checkers.challengeToCheckers(c.id, d.id);
  const [id, from] = last(d, MSG.CHALLENGE) as number[];
  check("a challenge: their window, and it was sent", from === c.id && last(c, MSG.CHALLENGE_SENT)?.[1] === d.id);
  command(a, CMD.ACCEPT_CHALLENGE, id, c.id);
  check("nobody else can say YES to it", c.conn.roomName() === "emporium");
  command(d, CMD.ACCEPT_CHALLENGE, id, c.id);
  check("YES with the table taken: both to table 2", c.conn.roomName() === `${ROOM}#2` && d.conn.roomName() === `${ROOM}#2`);
  const e = player();
  enter(e, `${ROOM}#2`);
  click(e, BLUE_LINE);
  wait(12_000);
  check("their game begins, the challenged player blue; nobody else got the seat", last(d, MSG.TURN_GAME_START)?.[3] === d.id && gameId(c) === gameId(d) && gameId(c) !== gameId(a));
  command(a, CMD.GET_ONGOING_GAMES, 1);
  check("both tables are in WATCH", last(a, MSG.CURRENT_GAMES_LIST)?.[1] === 2);
  const w = player();
  enter(w, "emporium");
  command(w, CMD.WATCH_GAME, 1, 2);
  check("and can be gone to", w.conn.roomName() === `${ROOM}#2`);
  const n = player();
  enter(n, "emporium");
  command(n, CMD.PLAY_NOW, 1);
  check("Play Now with every table playing: all seats are taken", last(n, MSG.GENERIC_ERROR)?.[0] === 4952);
  empty(a, b, c, d, e, w);
  command(n, CMD.PLAY_NOW, 1);
  wait(6000);
  check("with one free: there, and on to a seat", n.conn.roomName() === ROOM && queueStatus(ROOM, QUEUES.find((q) => q.name === "Checkers blue seat")!).performer === n.id);
  empty(n);
}
{
  const [a, b] = [player(), player()];
  for (const p of [a, b]) enter(p, "emporium");
  wait(1000);
  checkers.challengeToCheckers(a.id, b.id);
  wait(24_000);
  check("no answer: the challenger is told", /did not accept/.test(texts(a).join()));
  b.got = [];
  checkers.challengeToCheckers(a.id, b.id);
  check("not the same player again at once", !last(b, MSG.CHALLENGE));
  wait(60_000);
  addIgnore(b.id, a.id);
  checkers.challengeToCheckers(a.id, b.id);
  b.busy = "on a ride";
  checkers.challengeToCheckers(a.id, b.id);
  check("nor one who ignores you or is busy", !last(b, MSG.CHALLENGE));
}

db.close();
console.log(failures ? `\n${failures} failure(s)` : "\nall ok");
process.exit(failures ? 1 : 0);
