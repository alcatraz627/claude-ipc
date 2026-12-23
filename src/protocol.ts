/**
 * Wire framing for the broker socket: length-prefixed JSON.
 *
 * Each frame is a 4-byte big-endian length followed by that many UTF-8 bytes of
 * JSON. The FrameDecoder reassembles frames from a byte stream that may split a
 * frame across chunks or pack several into one.
 */

import { isProjectAddress } from "./projectAddress.ts";
import type { Message } from "./models.ts";

export const PROTOCOL_VERSION = 1;
// The hub-digest contract version (docs/contracts/hub-digest.md) — additive-only
// after v1; every digest/asks response carries it beside PROTOCOL_VERSION.
export const HUB_CONTRACT_VERSION = 1;
export const MAX_FRAME_BYTES = 8 * 1024 * 1024; // guard against a runaway frame

/** Reserve room for the pagination metadata and the longest pending delivery state. */
export const PAGE_ENVELOPE_BYTES = Buffer.byteLength(JSON.stringify({
  ok: true, result: { messages: [], more: true, remaining: Number.MAX_SAFE_INTEGER },
}));

export function fitsDelivery(row: Message): boolean {
  const membership = row.contextPtr?.wake && isProjectAddress(row.toAlias) ? { projectMember: false } : {};
  return PAGE_ENVELOPE_BYTES + Buffer.byteLength(JSON.stringify({ ...row, ...membership, deliveryState: "delivered" })) <= MAX_FRAME_BYTES;
}

export type Op =
  | "seat_open"
  | "seat_close"
  | "register"
  | "heartbeat"
  | "leave"
  | "release"
  | "send"
  | "check"
  | "deliver"
  | "reply"
  | "accept"
  | "decline"
  | "snooze"
  | "done"
  | "cancel"
  | "await"
  | "list"
  | "projects"
  | "orphans"
  | "supersede"
  | "history"
  | "conversation"
  | "status"
  | "count"
  | "prune"
  | "digest"
  | "asks"
  | "grant"
  | "revoke"
  | "grants"
  | "board_post"
  | "board_read"
  | "board_topics"
  | "board_drop"
  | "unlock";

export interface Request {
  v: number;
  op: Op;
  args: Record<string, unknown>;
  // The caller's capability token for the alias it claims to act as. The broker
  // checks it against the alias's registered token for ownership-bearing ops.
  token?: string;
}

export type Response =
  | { ok: true; result: unknown }
  // `data` is optional structured context a client may render (e.g. no_peer carries
  // the live roster) — additive, so older clients that ignore it stay compatible.
  | { ok: false; error: { code: string; message: string; data?: unknown } };

/** Encode a value as one length-prefixed UTF-8 JSON frame. */
export function encodeFrame(value: unknown): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(value));
  if (json.byteLength > MAX_FRAME_BYTES) {
    throw new Error(`frame too large: ${json.byteLength} > ${MAX_FRAME_BYTES}`);
  }
  const out = new Uint8Array(4 + json.byteLength);
  new DataView(out.buffer).setUint32(0, json.byteLength, false);
  out.set(json, 4);
  return out;
}

/** Keep a response serialization failure local to the request that produced it. */
export function encodeResponse(response: Response): Uint8Array {
  try {
    return encodeFrame(response);
  } catch {
    return encodeFrame({ ok: false, error: { code: "bad_frame", message: "response cannot fit in a protocol frame" } });
  }
}

/**
 * Reassembles frames from a byte stream. Feed bytes with push(); it returns the
 * complete frames now available, buffering any trailing partial frame.
 */
export class FrameDecoder {
  private buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0);

  push(chunk: Uint8Array<ArrayBufferLike>): unknown[] {
    this.buf = concat(this.buf, chunk);
    const frames: unknown[] = [];
    for (;;) {
      if (this.buf.byteLength < 4) break;
      const len = new DataView(this.buf.buffer, this.buf.byteOffset, 4).getUint32(0, false);
      if (len > MAX_FRAME_BYTES) throw new Error(`frame too large: ${len} > ${MAX_FRAME_BYTES}`);
      if (this.buf.byteLength < 4 + len) break;
      const body = this.buf.subarray(4, 4 + len);
      frames.push(JSON.parse(new TextDecoder().decode(body)));
      this.buf = this.buf.subarray(4 + len);
    }
    return frames;
  }
}

function concat(a: Uint8Array<ArrayBufferLike>, b: Uint8Array<ArrayBufferLike>): Uint8Array<ArrayBufferLike> {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}
