/**
 * Surprise Gifts — the greeting card a gift carries.
 *
 * The client side is `CRoomItemGift`, `CRoomItemGiftHandler` and
 * `CGiftInterface` in `vmk_furniture_code`. Every code in the client's
 * `GiftItems` variable (1229-1232) is `CRoomObjectType…=["CRoomItemGift"]`.
 *
 * Protocol:
 * ```
 *   584 UseItem          [int ref, int 0]        double-click on a placed gift
 *   932 ReadGiftMessage  [int 1, int invRowId]   `OpenFromInventory` (quest page)
 *   931 WriteGiftMessage [int invId, int ref, int background,
 *                         canned headline (count first), canned body (count first)]
 *  2931 DisplayGiftMessage
 *        [int invId, int ref, int editable, int background,
 *         str headline, str body, str sender, str date]
 * ```
 * `invId` is the inventory the ref lives in: 1 for an inventory row, 0 for a
 * placed item. The client hands it straight back in 931, which is how the save
 * knows which table the ref names.
 *
 * The four backgrounds are `giftcard.1`-`4` -> `imagedownload.url` +
 * `image_38`-`41` + `_0.jpg` (Donald, Mickey, Holiday Card 1, Holiday Card 2),
 * and the layouts `vmk_gift_layout_1`-`4.window`.
 *
 * ⚠ 2931's headline and body are PLAIN strings (`GetStrFrom`), not canned
 * blocks, so the server renders the canned tokens to text once, at save time,
 * and the greeting is frozen from then on — as the client promises
 * ("Once a greeting is saved, it cannot be changed again").
 */
import { wordAt } from "./dictionary.js";
import { getUserById, type GiftGreeting } from "./db.js";
import { wireText, type OutgoingParam } from "./vmk-protocol.js";
import type { ChatToken } from "./chat-tokens.js";

/** The client's `GiftItems`: Blue/Red Surprise Gift, Stuffed Mickey, Mickey Hand with Cake. */
export const GIFT_ITEMS: ReadonlySet<number> = new Set([1229, 1230, 1231, 1232]);

export const isGift = (typeCode: number): boolean => GIFT_ITEMS.has(typeCode);

/** Layouts 1-4; `createGiftDialog` falls back to 1 below that. */
export const GIFT_BACKGROUNDS = 4;

/** Field sizes. The windows give no maxlength, so these are generous bounds. */
export const GIFT_HEADLINE_MAX = 64;
export const GIFT_BODY_MAX = 255;

/** State 1 of `item.<code>.ani.xml` plays the pop-up and stops; 0 is the closed box. */
export const GIFT_STATE_CLOSED = 0;
export const GIFT_STATE_OPEN = 1;

/**
 * How long the character stays out of the box. The 2007 newsletter: "After
 * about a minute the character returns to the box."
 */
export const GIFT_OPEN_MS = Number(process.env.VMK_GIFT_OPEN_MS ?? 60_000);

function capitalise(word: string): string {
  return word ? word[0].toUpperCase() + word.slice(1) : word;
}

/**
 * Render a greeting's canned tokens the way `TransformCannedMsgToString` would
 * show them, for a string that is shown to OTHER players later.
 *
 * Dictionary words resolve (spacing is part of the stream, so they are simply
 * joined), a line break is `\r`, a friend is named in the form chosen. Free
 * text survives only when it is the writer's own name — the one thing the
 * client legitimately sends unfiltered (see `reEmit`); anything else is a word
 * the dictionary rejected, and becomes asterisks as it would in chat.
 */
export function greetingText(tokens: ChatToken[], ownName: string, maxChars: number): string {
  const own = ownName.trim().toLowerCase();
  let out = "";
  for (const token of tokens) {
    switch (token.kind) {
      case "word": {
        const word = wordAt(token.index);
        if (word) out += token.capitalised ? capitalise(word) : word;
        break;
      }
      case "break":
        out += "\r";
        break;
      case "room":
        out += token.text;
        break;
      case "text":
        out += own !== "" && token.text.trim().toLowerCase() === own ? token.text : "*".repeat(Math.max(1, Math.min(64, token.text.length)));
        break;
      case "friend": {
        const user = getUserById(token.code);
        const name = user?.character_name ?? user?.username;
        if (!name) out += "***";
        else out += token.form === "genitive" ? `${name}'s` : token.form === "plural" ? `${name}s` : name;
        break;
      }
      case "censored":
        out += "*".repeat(Math.max(1, Math.min(64, token.length)));
        break;
    }
    if (out.length >= maxChars) break;
  }
  return out.slice(0, maxChars).replace(/^[\s\r]+|[\s\r]+$/g, "");
}

/** "wrote on 12/17/2007" — the date a greeting was saved, US order. */
export function greetingDate(at: number): string {
  const d = new Date(at);
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
}

/**
 * `2931` for one gift. An unwritten gift goes out with empty strings and
 * background 1: `createGiftDialog` then fills the card's defaults from
 * `giftcard.1` and puts the radio buttons on the Donald card.
 */
export function displayGiftParams(
  invId: number,
  ref: number,
  editable: boolean,
  greeting: GiftGreeting | undefined,
): OutgoingParam[] {
  return [
    { int: invId },
    { int: ref },
    { int: editable ? 1 : 0 },
    { int: greeting?.background ?? 1 },
    { str: wireText(greeting?.headline ?? "") },
    { str: wireText(greeting?.body ?? "") },
    { str: wireText(greeting?.senderName ?? "") },
    { str: greeting ? greetingDate(greeting.savedAt) : "" },
  ];
}
