/**
 * Check a card the owner signed on their phone.
 *
 * A card is a short instruction the owner writes away from the terminal. The phone signs
 * it with a key that only unlocks for the owner, and the public half is installed here.
 * A card that verifies is the owner's own message. Details: docs/owner-proof.md.
 */

import { createHash, createPublicKey, createVerify } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ContextPtr, OwnerCard } from "./models.ts";

export const SIGNED_REPLIES = true;

const KEY_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Verbs that answer something already said: a follow-up on a card, an answer to an agent's question. */
const REPLY_VERBS = new Set(["followup", "answer"]);

/**
 * The exact bytes the owner's device signed: one line of JSON, keys in this order, no spaces.
 * A follow-up or an answer also signs the id of the card or question it is about, right after
 * the verb, so the same words cannot be moved onto another thread. An answer that says whether
 * it settles the question signs that too, right after the parent; an answer signed before that
 * field existed has no `terminal` key and is read as not settling.
 */
export function cardSignedBytes(c: OwnerCard): string {
  return JSON.stringify({
    v: 1,
    id: c.id,
    verb: c.verb,
    ...(REPLY_VERBS.has(c.verb) ? { parent: c.parent ?? null } : {}),
    ...(c.verb === "answer" && typeof c.terminal === "boolean" ? { terminal: c.terminal } : {}),
    project: c.project ?? null,
    session: c.session ?? null,
    text_sha256: createHash("sha256").update(c.text ?? "", "utf8").digest("hex"),
    created: c.created,
    expires: c.expires,
    nonce: c.nonce,
  });
}

export type CardCheck = { ok: true; keyId: string; scope: string } | { ok: false; code: string; detail: string };

export interface CardContext {
  /** The message body the card arrived in. */
  body: string;
  /** The session reading it: its name and the folder it works in. */
  self: string;
  cwd: string;
  keysDir: string;
  now: number;
  conversationId?: string | null;
  cardParent?: ContextPtr["cardParent"];
}

function parentError(card: OwnerCard, ctx: Pick<CardContext, "conversationId" | "cardParent">): Extract<CardCheck, { ok: false }> | null {
  if (!REPLY_VERBS.has(card.verb)) return null;
  const parent = ctx.cardParent;
  if (parent && parent.id === card.parent && parent.firstLine && parent.conversationId && parent.conversationId === ctx.conversationId) return null;
  return { ok: false, code: "wrong_parent", detail: "the stored parent does not match this conversation" };
}

const inside = (cwd: string, project: string): boolean => cwd === project || cwd.startsWith(project.endsWith("/") ? project : `${project}/`);

type SignatureCheck = { ok: true; keyId: string } | { ok: false; code: string; detail: string };

/** The checks every card faces, whoever delivered it: a well-formed card, an installed key, a matching signature, not expired. */
function checkSignedCard(card: OwnerCard, keysDir: string, now: number): SignatureCheck {
  if (!card || typeof card !== "object") return { ok: false, code: "incomplete", detail: "the card is missing" };
  const sig = card.sig;
  if (!sig || typeof sig.value !== "string") return { ok: false, code: "unsigned", detail: "the card carries no signature" };
  if (sig.alg !== "ES256") return { ok: false, code: "bad_alg", detail: "only ES256 signatures are accepted" };
  if (typeof sig.key_id !== "string" || !KEY_ID.test(sig.key_id)) return { ok: false, code: "bad_key_name", detail: "the key name is not valid" };
  const textOrNone = (v: unknown): boolean => v === null || v === undefined || typeof v === "string";
  if (
    typeof card.id !== "string" || typeof card.verb !== "string" || typeof card.text !== "string" || typeof card.created !== "number" ||
    typeof card.expires !== "number" || typeof card.nonce !== "string" || !textOrNone(card.project) || !textOrNone(card.session) ||
    !(card.terminal === undefined || card.terminal === null || typeof card.terminal === "boolean")
  ) {
    return { ok: false, code: "incomplete", detail: "the card is missing a signed field, or one has the wrong type" };
  }
  if (REPLY_VERBS.has(card.verb) && (typeof card.parent !== "string" || !card.parent || !card.parent.isWellFormed())) {
    return { ok: false, code: "incomplete", detail: `a ${card.verb} must name the card or question it is about` };
  }
  // Broken Unicode hashes the same as its replacement character, so two different texts could share a signature.
  if (![card.id, card.verb, card.text, card.nonce, card.project ?? "", card.session ?? ""].every((s) => s.isWellFormed())) {
    return { ok: false, code: "bad_text", detail: "a signed field holds broken Unicode" };
  }
  const file = join(keysDir, `${sig.key_id}.pem`);
  if (!existsSync(file)) return { ok: false, code: "unknown_key", detail: `no owner key called ${sig.key_id} is installed` };
  try {
    const key = createPublicKey(readFileSync(file));
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return { ok: false, code: "bad_key", detail: "the installed key is not a P-256 key" };
    if (!createVerify("SHA256").update(cardSignedBytes(card), "utf8").verify(key, Buffer.from(sig.value, "base64"))) {
      return { ok: false, code: "bad_signature", detail: "the signature does not match the card" };
    }
  } catch {
    return { ok: false, code: "unreadable", detail: "the signature or the installed key could not be read" };
  }
  if (card.expires <= now) return { ok: false, code: "expired", detail: "the card has passed its expiry time" };
  return { ok: true, keyId: sig.key_id };
}

/**
 * Decide whether a card is the owner's and is meant for this session. Never throws.
 *
 * Four things must hold: the signature matches an installed owner key, the card has not
 * expired, the message body ends with the signed text (so the words shown are the words
 * signed), and the card names this session or a project folder this session works in
 * (so a card lifted from one inbox cannot be replayed into another).
 */
export function verifyOwnerCard(card: OwnerCard, ctx: CardContext): CardCheck {
  const signed = checkSignedCard(card, ctx.keysDir, ctx.now);
  if (!signed.ok) return signed;
  const parent = parentError(card, ctx);
  if (parent) return parent;
  const keyId = signed.keyId;
  const text = card.text as string; // checkSignedCard has proved it is a string
  // The whole message must be the signed text under the one heading frontdesk writes, built
  // here from signed fields. Matching only the ending would let unsigned words ride in front.
  const heading =
    card.verb === "followup"
      ? `Owner follow-up ${card.id} on ${card.parent}`
      : card.verb === "answer"
        ? `Owner answer ${card.id} on ${card.parent}`
        : `Owner card ${card.id} (${card.verb})${card.project ? ` for ${basename(card.project)}` : ""}`;
  // Frontdesk adds one more thing: where the files named in the signed text sit on disk. That
  // line is rebuilt here from the signed text, so it cannot carry words the owner did not sign.
  const shas = [...new Set([...text.matchAll(/fd-file:([0-9a-f]{64})/g)].map((m) => m[1] as string))];
  const filesDir = join(dirname(ctx.keysDir), "files");
  const trailer = shas.length ? `\n\nAttached files, by the name after fd-file: in the text above:\n${shas.map((s) => join(filesDir, s)).join("\n")}` : "";
  if (ctx.body !== `${heading}\n\n${text}${trailer}` && ctx.body !== text) return { ok: false, code: "body_differs", detail: "the message text is not the text that was signed" };
  if (card.session) {
    if (card.session !== ctx.self) return { ok: false, code: "other_session", detail: `the card was signed for session ${card.session}` };
    return { ok: true, keyId, scope: `session ${card.session}` };
  }
  if (card.project) {
    if (!inside(ctx.cwd, card.project)) return { ok: false, code: "other_project", detail: `the card was signed for ${card.project}` };
    return { ok: true, keyId, scope: `project ${card.project}` };
  }
  return { ok: false, code: "no_scope", detail: "the card names no session and no project" };
}

export type RelayCheck =
  | { ok: true; keyId: string; scope: string; forReader: boolean }
  | { ok: false; code: string; detail: string };

/**
 * Decide whether a card a peer forwarded is the owner's, and whether it was signed for this reader. Never throws.
 *
 * The signature, key and expiry are checked exactly as for a card delivered by the owner. The
 * message body and the sender are not part of it: the body is the relaying peer's own note, and
 * the signed text is read from the card itself, whose hash the signature already covers. A card
 * that names some other session or project still verifies as the owner's signature, but
 * `forReader` is false, so the receiver keeps the confirm step.
 */
export function verifyRelayedCard(card: OwnerCard, ctx: Pick<CardContext, "self" | "cwd" | "keysDir" | "now" | "conversationId" | "cardParent">): RelayCheck {
  const signed = checkSignedCard(card, ctx.keysDir, ctx.now);
  if (!signed.ok) return signed;
  const parent = parentError(card, ctx);
  if (parent) return parent;
  if (card.session) return { ok: true, keyId: signed.keyId, scope: `session ${card.session}`, forReader: card.session === ctx.self };
  if (card.project) return { ok: true, keyId: signed.keyId, scope: `project ${card.project}`, forReader: inside(ctx.cwd, card.project) };
  return { ok: true, keyId: signed.keyId, scope: "no session and no project", forReader: false };
}

/** Are these two copies of one signed card? Compares every signed field and the signature, not the object's shape. */
export function sameSignedCard(a: OwnerCard, b: OwnerCard): boolean {
  if (!a?.sig || !b?.sig || a.text !== b.text) return false;
  return cardSignedBytes(a) === cardSignedBytes(b) && a.sig.value === b.sig.value && a.sig.key_id === b.sig.key_id && a.sig.alg === b.sig.alg;
}
