/**
 * Application messages (box 6). Everything a member says travels as one of these, encrypted
 * as an MLS application message. Edits, deletes, reactions and receipts refer to a message id.
 */
import { randomBytes, toHex } from '../util/bytes.js';
import { jsonBytes, parseJsonBytes } from '../util/codec.js';
import { KeyholdError } from '../util/errors.js';

export interface AttachmentRef {
  /** Blob store reference. */
  ref: string;
  /** base64url AES-256 key for this attachment only. */
  key: string;
  /** base64url SHA-256 of the sealed blob, checked before opening. */
  hash: string;
  size: number;
  mime?: string;
  name?: string;
}

export type AppContent =
  /** `reply`: the id of the message this one answers. `fwd`: a copy of a message from another chat. */
  | { t: 'text'; body: string; reply?: string; fwd?: true }
  /** Replace the text of message `ref`. Receivers accept it only from that message's author. */
  | { t: 'edit'; ref: string; body: string }
  | { t: 'delete'; ref: string }
  | { t: 'react'; ref: string; emoji: string }
  | { t: 'receipt'; ref: string; kind: 'delivered' | 'read' }
  | { t: 'attachment'; file: AttachmentRef; caption?: string; reply?: string; fwd?: true }
  /** Pin message `ref` to the top of the chat (`on`), or take it off. Who may is the app's rule. */
  | { t: 'pin'; ref: string; on: boolean }
  /** Group name and avatar. Receivers accept it only from admins. */
  | { t: 'meta'; name?: string; avatar?: string }
  /** A non-owner admin asks the space manager's app to grant channel access. */
  | { t: 'sys.grant'; address: string; expiresAt: number }
  /**
   * The space owner ends this room (Close chat). Receivers accept it only from the owner.
   * `moved`: a duplicate DM room retired in favour of another room with the same person.
   */
  | { t: 'sys.close'; reason?: 'closed' | 'moved' };

/**
 * `fast`: sent without a sync first (`ChatOptions.sendFreshMs`). A device that turns out to have
 * been removed in that epoch is told to take such messages back (`retracted` event).
 *
 * `orig`: this is a repeat (see `repostStale`) of the fast-sent ciphertext with this hash.
 */
export type AppMessage = AppContent & { v: 1; id: string; ts: number; fast?: true; orig?: string };

/**
 * A type this version doesn't know (from a newer app) is still delivered, so the app can skip it
 * quietly instead of reporting a message it couldn't read.
 */
const TYPE = /^[a-z][a-z0-9.]{0,31}$/;

export function newMessageId(): string {
  return toHex(randomBytes(12));
}

/**
 * Encode with padding, so the storage can't tell "ok" from a paragraph: lengths are rounded up
 * to 256, 512, 1024, ... 16 KiB, then to multiples of 16 KiB. MLS pads only small messages.
 */
export function encodeAppMessage(m: AppMessage): Uint8Array {
  const base = jsonBytes(m).length;
  const overhead = 7; // ,"~":""
  const need = base + overhead;
  let target = 256;
  while (target < need && target < 16384) target *= 2;
  if (target < need) target = Math.ceil(need / 16384) * 16384;
  return jsonBytes({ ...m, '~': ' '.repeat(target - need) });
}

export function decodeAppMessage(b: Uint8Array): AppMessage {
  const m = parseJsonBytes<AppMessage & { '~'?: string }>(b, 'message');
  delete m['~'];
  if (!m || m.v !== 1 || typeof m.id !== 'string' || typeof m.t !== 'string' || !TYPE.test(m.t)) throw new KeyholdError('bad_format', 'unknown message');
  return m;
}
