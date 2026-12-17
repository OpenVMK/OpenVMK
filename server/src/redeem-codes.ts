/**
 * Secret codes: the inventory's CODES tab (`CInvPageCode`, cast 565d7caa).
 *
 * The client sends `13 CodeRedemption [str code]`: the four 4-character boxes
 * run together, lower case as typed, no dashes. Its own reply handler
 * (`2013 _CodeRedemptionOK`) only `put`s to the message window, so everything
 * the player sees is ours to send: an alert with the result, the new credit
 * balance and a refreshed inventory grid.
 *
 * Every code can be redeemed once per player. `maxUses` caps redemptions across
 * everyone: 1 is the old single-use code, 0 the multi-use one. A code may give
 * several rewards at once; a clothing reward may name a variant for female
 * characters, since tops come per sex (44xxx male, 34xxx female).
 *
 * Staff edit codes in Housekeeping (#/codes). Both servers open this database
 * and the game reads the row on every attempt, so a save needs no restart.
 */
import { ITEM_CATEGORY, addItems, db, getOutfit, getUserById, grantItemPair, grantItems, setCredits } from "./db.js";
import { itemName } from "./catalog.js";
import { isPairedTeleporter } from "./furni-footprint.js";
import { guessCategory, inventoryCategory } from "./item-codes.js";

export interface CodeReward {
  kind: "item" | "credits";
  /** Item type code; 0 for credits. */
  code: number;
  /** ITEM_CATEGORY value; 0 for credits. */
  category: number;
  /** Clothing only: what a female character gets instead (0 = the same code). */
  femaleCode: number;
  /** Copies of an item (PAIRS for a teleporter). */
  count: number;
  /** Credits; 0 for items. */
  amount: number;
}

export interface RedeemCode {
  /** 16 characters, A-Z and 0-9, stored without dashes. */
  code: string;
  enabled: boolean;
  /** Redemptions allowed across all players; 0 = no limit. */
  maxUses: number;
  /** Epoch ms; null = always. */
  startsAt: number | null;
  expiresAt: number | null;
  rewards: CodeReward[];
  /** Staff-only: where the code came from. */
  note: string;
  /** Shown to the player; `%name%` and `%prize%` are filled in. Empty = DEFAULT_MESSAGE. */
  message: string;
  createdBy: number | null;
  createdAt: number;
  updatedBy: number | null;
  updatedAt: number;
}

export const DEFAULT_MESSAGE = "Congratulations, %name%! Your code gave you %prize%.";
export const CODE_LENGTH = 16;

const MAX_REWARDS = 20;
const MAX_ITEM_COUNT = 100;
const MAX_CREDITS = 1_000_000;
const MAX_USES = 10_000_000;
const NOTE_MAX = 200;
const MESSAGE_MAX = 240;

/* ------------------------------------------------------------------- schema */

const existed = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'redeem_codes'").get() !== undefined;

db.exec(`
  CREATE TABLE IF NOT EXISTS redeem_codes (
    code         TEXT    PRIMARY KEY,             -- 16 x [A-Z0-9], no dashes
    enabled      INTEGER NOT NULL DEFAULT 1,
    max_uses     INTEGER NOT NULL DEFAULT 0,      -- across everyone; 0 = unlimited
    starts_at    INTEGER,
    expires_at   INTEGER,
    rewards_json TEXT    NOT NULL DEFAULT '[]',
    note         TEXT    NOT NULL DEFAULT '',
    message      TEXT    NOT NULL DEFAULT '',
    created_by   INTEGER,
    created_at   INTEGER NOT NULL,
    updated_by   INTEGER,
    updated_at   INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS redeem_code_claims (
    code       TEXT    NOT NULL,
    user_id    INTEGER NOT NULL,
    claimed_at INTEGER NOT NULL,
    PRIMARY KEY (code, user_id)
  );
  CREATE INDEX IF NOT EXISTS redeem_code_claims_user ON redeem_code_claims (user_id);
`);

/* --------------------------------------------------------------- validation */

/** `3wce-4vrw cdb7 mdeq` -> `3WCE4VRWCDB7MDEQ`. */
export function normalizeCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** `3WCE4VRWCDB7MDEQ` -> `3WCE-4VRW-CDB7-MDEQ`. */
export function formatCode(code: string): string {
  return code.match(/.{1,4}/g)?.join("-") ?? code;
}

/** A fresh random code nobody has yet. No 0/O/1/I, which read alike. */
export function generateCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (;;) {
    let s = "";
    for (let i = 0; i < CODE_LENGTH; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
    if (!getCode(s)) return s;
  }
}

/**
 * Check and normalise a code from untrusted input (the /hk POST). Throws an
 * Error whose message is fit to show staff.
 */
export function parseCodeDraft(input: unknown): Pick<RedeemCode, "code" | "enabled" | "maxUses" | "startsAt" | "expiresAt" | "rewards" | "note" | "message"> {
  if (!input || typeof input !== "object") throw new Error("Bad code.");
  const c = input as Record<string, unknown>;
  const whole = (v: unknown, what: string, min: number, max: number): number => {
    const n = typeof v === "string" && v.trim() === "" ? NaN : Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${what} must be a whole number from ${min} to ${max}.`);
    return n;
  };
  const time = (v: unknown, what: string): number | null => {
    if (v == null || v === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${what} is not a valid date.`);
    return Math.trunc(n);
  };

  const code = normalizeCode(String(c.code ?? ""));
  // The client's four boxes take exactly 4 letters/digits each, so anything
  // else could never be typed in.
  if (code.length !== CODE_LENGTH) throw new Error(`A code is ${CODE_LENGTH} letters and digits (4 groups of 4).`);

  if (!Array.isArray(c.rewards) || c.rewards.length > MAX_REWARDS) {
    throw new Error(`A code gives at most ${MAX_REWARDS} rewards.`);
  }
  const rewards = (c.rewards as unknown[]).map((raw, i): CodeReward => {
    const at = `Reward ${i + 1}`;
    if (!raw || typeof raw !== "object") throw new Error(`${at} is malformed.`);
    const r = raw as Record<string, unknown>;
    if (r.kind === "credits") {
      return { kind: "credits", code: 0, category: 0, femaleCode: 0, count: 1, amount: whole(r.amount, `${at}: credits`, 1, MAX_CREDITS) };
    }
    if (r.kind !== "item") throw new Error(`${at}: kind must be "item" or "credits".`);
    const itemCode = whole(r.code, `${at}: item code`, 1, 999_999);
    const cat = Number(r.category);
    const category = Number.isInteger(cat) && cat >= 1 && cat <= 4 ? inventoryCategory(itemCode, cat) : guessCategory(itemCode);
    const femaleCode = category === ITEM_CATEGORY.clothes && r.femaleCode ? whole(r.femaleCode, `${at}: female variant`, 0, 999_999) : 0;
    const count = category === ITEM_CATEGORY.clothes ? 1 : whole(r.count ?? 1, `${at}: count`, 1, MAX_ITEM_COUNT);
    return { kind: "item", code: itemCode, category, femaleCode, count, amount: 0 };
  });
  const enabled = c.enabled === true;
  if (enabled && rewards.length === 0) throw new Error("Add at least one reward before turning the code on.");

  const startsAt = time(c.startsAt, "The start");
  const expiresAt = time(c.expiresAt, "The expiry");
  if (startsAt !== null && expiresAt !== null && expiresAt <= startsAt) throw new Error("The expiry must come after the start.");

  return {
    code,
    enabled,
    maxUses: whole(c.maxUses ?? 0, "Max uses", 0, MAX_USES),
    startsAt,
    expiresAt,
    rewards,
    note: typeof c.note === "string" ? c.note.trim().slice(0, NOTE_MAX) : "",
    message: typeof c.message === "string" ? c.message.trim().slice(0, MESSAGE_MAX) : "",
  };
}

/* ------------------------------------------------------------------ storage */

type Row = Record<string, unknown>;

function rowToCode(r: Row): RedeemCode {
  let rewards: CodeReward[] = [];
  try {
    const parsed: unknown = JSON.parse(String(r.rewards_json));
    if (Array.isArray(parsed)) rewards = parsed as CodeReward[];
  } catch {
    /* a damaged row gives nothing rather than throwing at the player */
  }
  return {
    code: String(r.code),
    enabled: Number(r.enabled) === 1,
    maxUses: Number(r.max_uses),
    startsAt: r.starts_at == null ? null : Number(r.starts_at),
    expiresAt: r.expires_at == null ? null : Number(r.expires_at),
    rewards,
    note: String(r.note ?? ""),
    message: String(r.message ?? ""),
    createdBy: r.created_by == null ? null : Number(r.created_by),
    createdAt: Number(r.created_at),
    updatedBy: r.updated_by == null ? null : Number(r.updated_by),
    updatedAt: Number(r.updated_at),
  };
}

export function getCode(code: string): RedeemCode | undefined {
  const row = db.prepare("SELECT * FROM redeem_codes WHERE code = ?").get(normalizeCode(code)) as Row | undefined;
  return row ? rowToCode(row) : undefined;
}

export function listCodes(): Array<RedeemCode & { uses: number }> {
  const uses = new Map(
    (db.prepare("SELECT code, COUNT(*) AS n FROM redeem_code_claims GROUP BY code").all() as Row[]).map((r) => [
      String(r.code),
      Number(r.n),
    ]),
  );
  return (db.prepare("SELECT * FROM redeem_codes ORDER BY updated_at DESC").all() as Row[]).map((r) => {
    const c = rowToCode(r);
    return { ...c, uses: uses.get(c.code) ?? 0 };
  });
}

export function useCount(code: string): number {
  return Number((db.prepare("SELECT COUNT(*) AS n FROM redeem_code_claims WHERE code = ?").get(code) as Row).n);
}

/** Who redeemed a code, newest first. */
export function listClaims(code: string, limit = 200): Array<{ userId: number; claimedAt: number }> {
  return (
    db.prepare("SELECT user_id, claimed_at FROM redeem_code_claims WHERE code = ? ORDER BY claimed_at DESC LIMIT ?").all(code, limit) as Row[]
  ).map((r) => ({ userId: Number(r.user_id), claimedAt: Number(r.claimed_at) }));
}

/** Codes a player has redeemed, newest first. */
export function claimsOf(userId: number): Array<{ code: string; claimedAt: number }> {
  return (
    db.prepare("SELECT code, claimed_at FROM redeem_code_claims WHERE user_id = ? ORDER BY claimed_at DESC").all(userId) as Row[]
  ).map((r) => ({ code: String(r.code), claimedAt: Number(r.claimed_at) }));
}

/**
 * Validate `input` and store it. `original` is the code being edited (null for
 * a new one); renaming moves its claims with it. Throws a staff-readable Error.
 */
export function saveCode(original: string | null, input: unknown, staffId: number | null): RedeemCode {
  const c = parseCodeDraft(input);
  const from = original === null ? null : normalizeCode(original);
  const clash = getCode(c.code);
  if (clash && c.code !== from) throw new Error(`${formatCode(c.code)} already exists.`);
  const before = from === null ? undefined : getCode(from);
  if (from !== null && !before) throw new Error("That code no longer exists.");
  const at = Date.now();

  db.exec("BEGIN IMMEDIATE");
  try {
    if (before && from !== c.code) {
      db.prepare("DELETE FROM redeem_codes WHERE code = ?").run(from);
      db.prepare("UPDATE redeem_code_claims SET code = ? WHERE code = ?").run(c.code, from);
    }
    db.prepare(
      `INSERT INTO redeem_codes (code, enabled, max_uses, starts_at, expires_at, rewards_json, note, message, created_by, created_at, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(code) DO UPDATE SET
         enabled = excluded.enabled, max_uses = excluded.max_uses, starts_at = excluded.starts_at,
         expires_at = excluded.expires_at, rewards_json = excluded.rewards_json, note = excluded.note,
         message = excluded.message, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).run(
      c.code,
      c.enabled ? 1 : 0,
      c.maxUses,
      c.startsAt,
      c.expiresAt,
      JSON.stringify(c.rewards),
      c.note,
      c.message,
      before?.createdBy ?? staffId,
      before?.createdAt ?? at,
      staffId,
      at,
    );
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return getCode(c.code)!;
}

/** Remove a code and everyone's record of redeeming it. */
export function deleteCode(code: string): boolean {
  const c = normalizeCode(code);
  db.prepare("DELETE FROM redeem_code_claims WHERE code = ?").run(c);
  return Number(db.prepare("DELETE FROM redeem_codes WHERE code = ?").run(c).changes) > 0;
}

/** Let everyone (or one player) redeem a code again. Returns the records cleared. */
export function resetClaims(code: string, userId?: number): number {
  const c = normalizeCode(code);
  return Number(
    (userId === undefined
      ? db.prepare("DELETE FROM redeem_code_claims WHERE code = ?").run(c)
      : db.prepare("DELETE FROM redeem_code_claims WHERE code = ? AND user_id = ?").run(c, userId)
    ).changes,
  );
}

/* ------------------------------------------------------------------ wording */

/** What the player is told they got. */
export function rewardText(r: CodeReward, sex = 0): string {
  if (r.kind === "credits") return `${r.amount} credits`;
  const name = itemName(sex === 1 && r.femaleCode ? r.femaleCode : r.code);
  return r.count > 1 ? `${r.count} x ${name}` : name;
}

/** What staff see: includes the code(s). */
export function rewardLabel(r: CodeReward): string {
  if (r.kind === "credits") return `${r.amount} credits`;
  const female = r.femaleCode ? ` / F ${itemName(r.femaleCode)} [${r.femaleCode}]` : "";
  return `${r.count > 1 ? `${r.count} x ` : ""}${itemName(r.code)} [${r.code}]${female}`;
}

function joinList(parts: string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/* ------------------------------------------------------------------- redeem */

export type RedeemResult =
  | { ok: true; code: RedeemCode; text: string; message: string; credits?: number; items: boolean }
  | { ok: false; reason: "throttled" | "invalid" | "used" | "exhausted"; message: string };

/**
 * The game's texts. The first is Disney's own (`inv.feeding.codes.too.quickly`);
 * the original refusals were server strings that did not survive, so these are
 * plain and short.
 */
export const REFUSAL = {
  throttled: "You are typing the codes too fast. In a moment you will be able to enter another code.",
  invalid: "Sorry, that code is not valid. Please check it and try again.",
  used: "You have already used this code.",
  exhausted: "Sorry, this code has already been used up.",
} as const;

/*
 * Guessing: a short gap between any two attempts, and a longer lock-out after
 * a run of wrong codes. Kept per player (not per connection), so reconnecting
 * does not reset it. Game-server memory only; a restart clears it.
 */
const MIN_GAP_MS = 2_000;
const MAX_FAILS = 5;
const FAIL_WINDOW_MS = 10 * 60_000;
const LOCKOUT_MS = 5 * 60_000;
const attempts = new Map<number, { last: number; fails: number[]; lockedUntil: number }>();

function throttled(userId: number, now: number): boolean {
  const a = attempts.get(userId) ?? { last: 0, fails: [], lockedUntil: 0 };
  attempts.set(userId, a);
  if (now < a.lockedUntil || now - a.last < MIN_GAP_MS) return true;
  a.last = now;
  return false;
}

function noteFailure(userId: number, now: number): void {
  const a = attempts.get(userId);
  if (!a) return;
  a.fails = a.fails.filter((t) => now - t < FAIL_WINDOW_MS);
  a.fails.push(now);
  if (a.fails.length >= MAX_FAILS) {
    a.lockedUntil = now + LOCKOUT_MS;
    a.fails = [];
  }
}

/**
 * A player typed `raw` into the CODES tab. Applies every rule and, if the code
 * is good, grants every reward and records the claim. Telling the connected
 * player is mus-server.ts's job.
 */
export function redeem(userId: number, name: string, raw: string): RedeemResult {
  const now = Date.now();
  if (throttled(userId, now)) return { ok: false, reason: "throttled", message: REFUSAL.throttled };
  const fail = (reason: "invalid" | "used" | "exhausted"): RedeemResult => {
    noteFailure(userId, now);
    return { ok: false, reason, message: REFUSAL[reason] };
  };

  const normalized = normalizeCode(raw);
  if (normalized.length !== CODE_LENGTH) return fail("invalid");
  const code = getCode(normalized);
  if (
    !code ||
    !code.enabled ||
    code.rewards.length === 0 ||
    (code.startsAt !== null && now < code.startsAt) ||
    (code.expiresAt !== null && now >= code.expiresAt)
  ) {
    return fail("invalid");
  }

  // Claim first, inside one write transaction, so two connections racing the
  // last use of a single-use code cannot both win.
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT 1 FROM redeem_code_claims WHERE code = ? AND user_id = ?").get(code.code, userId)) {
      db.exec("ROLLBACK");
      return fail("used");
    }
    if (code.maxUses > 0 && useCount(code.code) >= code.maxUses) {
      db.exec("ROLLBACK");
      return fail("exhausted");
    }
    db.prepare("INSERT INTO redeem_code_claims (code, user_id, claimed_at) VALUES (?, ?, ?)").run(code.code, userId, now);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  const sex = getOutfit(userId)?.sex ?? 0;
  const reason = `Secret Code (${formatCode(code.code)})`;
  let credits: number | undefined;
  let items = false;
  const got: string[] = [];
  for (const r of code.rewards) {
    if (r.kind === "credits") {
      credits = (getUserById(userId)?.credits ?? 0) + r.amount;
      setCredits(userId, credits, reason);
      got.push(rewardText(r, sex));
      continue;
    }
    if (r.category === ITEM_CATEGORY.clothes) {
      const garment = sex === 1 && r.femaleCode ? r.femaleCode : r.code;
      const added = grantItems(userId, [garment], r.category);
      items ||= added > 0;
      got.push(rewardText(r, sex) + (added === 0 ? " (you already had it)" : ""));
      continue;
    }
    if (r.category === ITEM_CATEGORY.items && isPairedTeleporter(r.code)) {
      for (let i = 0; i < r.count; i++) grantItemPair(userId, r.code, r.category);
    } else {
      addItems(userId, Array<number>(r.count).fill(r.code), r.category);
    }
    items = true;
    got.push(rewardText(r, sex));
  }

  const text = joinList(got);
  const message = (code.message || DEFAULT_MESSAGE).replace(/%name%/gi, () => name).replace(/%prize%/gi, () => text);
  attempts.get(userId)!.fails = [];
  return { ok: true, code, text, message, credits, items };
}

/* --------------------------------------------------------------------- seed */

/**
 * Disney's published codes, from the VMK wiki's code list (last edited Nov 2008).
 * The ten "current" codes are on; the ten reported dead by then are stored off,
 * for staff to switch on for an event. The three Kellogg's pin codes ended as
 * 1 credit; they are stored with their original pins.
 */
const credits = (amount: number): CodeReward => ({ kind: "credits", code: 0, category: 0, femaleCode: 0, count: 1, amount });
const pin = (code: number): CodeReward => ({ kind: "item", code, category: ITEM_CATEGORY.pins, femaleCode: 0, count: 1, amount: 0 });
const OFFICIAL: Array<[string, boolean, CodeReward[], string]> = [
  ["3WCE4VRWCDB7MDEQ", true, [credits(100)], "Pirates of the Caribbean Treasure Hunt Quest"],
  ["QNELNTBWKLDUGB2C", true, [credits(500)], "Disney Magazine, June 2005"],
  ["WBRKLBAGKQNLB9N9", true, [credits(500)], "Disney Magazine, July 2005"],
  ["62RHTFR5773VAEYM", true, [credits(100)], "Disney e-mail"],
  ["4JVU7BJ3BK69EEDQ", true, [credits(100)], "Disney Vacation Club"],
  ["A8TM5VAMFTNBEYXE", true, [credits(50)], "E-mail"],
  ["GQYMEBVXFAEGQHH6", true, [credits(50)], "Disney park map pamphlet"],
  ["4CJ42XVHRLLBW3N3", true, [credits(50)], "Disney Remix Mania CD"],
  ["PF7RUXBEMZG85LSV", true, [credits(50)], "Disney Adventures, April 2006"],
  [
    "LAB9RR3KEBSKB9D3",
    true,
    // "VMK T-Shirt Exclusive" in the shop texts; the female pairing is a best guess.
    [{ kind: "item", code: 44040, category: ITEM_CATEGORY.clothes, femaleCode: 34137, count: 1, amount: 0 }],
    "VMK wristband (VMK T-Shirt)",
  ],
  ["VTSL8CXSGDMJBB3P", false, [credits(50)], "Downtown Disney Jamba Juice (retired)"],
  ["LTDBMZBKG65VWBVX", false, [credits(50)], "NYC Disney Store (retired)"],
  ["QWKFYTWF69Z9YLQN", false, [credits(50)], "Walt Disney World (retired)"],
  ["L55HVB5UL6JY68CA", false, [credits(50)], "Disney Store flyer (retired)"],
  ["YBAXKBHBCRJB8Y5R", false, [credits(50)], "VMK Central flyer (retired)"],
  ["BL5ZPBFC2SCB7GHT", false, [credits(50)], "VMK flyer (retired)"],
  ["QQR4FF7FACFHPM6N", false, [credits(50)], "Radio Disney website (retired)"],
  ["KLS9R5699RJKCLUG", false, [pin(2031)], "Kellogg's cereal: Cursed Storm pin (retired; ended as 1 credit)"],
  ["EUF8B5BL9RKCY9ZW", false, [pin(2030)], "Kellogg's cereal: Buried in Treasure pin (retired; ended as 1 credit)"],
  ["MTNQJDL9AKT799BE", false, [pin(2032)], "Pirate Costume magic pin (retired; ended as 1 credit)"],
];

/** Once, when the table is first made: a code staff delete stays deleted. */
if (!existed) {
  const at = Date.now();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO redeem_codes (code, enabled, max_uses, rewards_json, note, created_at, updated_at)
     VALUES (?, ?, 0, ?, ?, ?, ?)`,
  );
  for (const [code, on, rewards, note] of OFFICIAL) insert.run(code, on ? 1 : 0, JSON.stringify(rewards), note, at, at);
  console.log(`[codes] seeded ${OFFICIAL.length} official codes`);
}
