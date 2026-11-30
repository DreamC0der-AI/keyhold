/**
 * Key forks: two chains of MLS steps in one log. Every commit's GroupInfo names, signed by its
 * committer, the log entry it builds on (its parent), so anyone reading the log, member or not,
 * sees the same tree of steps. This module holds that tree and the rules that pick a branch:
 *
 * - A member that can open a step judges it itself: the first valid child of its own step wins
 *   (see Group.applyEntry). Nothing here overrides that.
 * - Someone who can't judge (a device that fell off the group's branch, a joiner, a new browser)
 *   follows the admins: at a fork, the branch holding the newest step signed by an admin (under
 *   the rules at the fork) is the group. With no admin step since the fork, nobody moves and
 *   joiners wait; an admin's app settles such a fork with a key update on its own branch.
 *
 * Entries from before parent links ("legacy") get a parent inferred from their epoch number.
 * That is wrong across old forks (epoch numbers repeat), so fork decisions start at the "cut":
 * the first linked step signed by a trusted admin (or the genesis, in groups with no legacy steps).
 */
import * as mls from 'ts-mls';
import { verifyGroupInfoSignature } from 'ts-mls/groupInfo.js';
import { decodeRatchetTree } from 'ts-mls/ratchetTree.js';
import { sha256 } from '../util/bytes.js';
import { b64, canonicalJson, jsonBytes, parseJsonBytes, unb64 } from '../util/codec.js';
import { certificateFromCredential, fingerprint, verifyDeviceCertificate } from './identity.js';
import { decodePolicy } from './policy.js';

/** Private-use GroupInfo extension: the log entry this GroupInfo's epoch was built on. */
export const PARENT_EXTENSION = 0xf0a3;

export interface ParentLink {
  /** Index of the parent log entry. */
  i: number;
  /** Hash of the parent entry's bytes (as in the log's hash chain). */
  h: string;
}

export function parentExtension(link: ParentLink): mls.Extension {
  return { extensionType: PARENT_EXTENSION, extensionData: jsonBytes({ i: link.i, h: link.h }) } as unknown as mls.Extension;
}

/** The parent link a GroupInfo carries; 'bad' when it has one that doesn't parse. */
export function parentLinkOf(gi: mls.GroupInfo): ParentLink | undefined | 'bad' {
  const e = gi.extensions.find((x) => (x.extensionType as unknown) === PARENT_EXTENSION);
  if (!e) return undefined;
  try {
    const l = parseJsonBytes<ParentLink>(e.extensionData, 'parent link');
    if (!Number.isInteger(l.i) || l.i < 0 || typeof l.h !== 'string') return 'bad';
    return { i: l.i, h: l.h };
  } catch {
    return 'bad';
  }
}

/** One log entry that creates an epoch: the genesis, or a commit with a valid GroupInfo. */
export interface BranchNode {
  /** Parent entry index; -1 for the genesis. */
  p: number;
  /** Epoch this entry creates (decimal). */
  e: string;
  /** Root fingerprint of the device that signed the GroupInfo (the committer). */
  r: string;
  /** That device's address. */
  d: string;
  /** Index into `Branches.sets`: the admins under this entry's rules. */
  a: number;
  /** Short hash of the GroupInfo bytes: a copy of an earlier GroupInfo is not a new step. */
  g: string;
  /** The parent came from a signed link (or this is the genesis), not from the epoch number. */
  l?: 1;
  /** An external commit (someone joining or rejoining). */
  x?: 1;
}

export interface Branches {
  v: 1;
  groupId?: string;
  nodes: Record<string, BranchNode>;
  sets: string[][];
}

export const emptyBranches = (): Branches => ({ v: 1, nodes: {}, sets: [] });

interface EntryLike {
  i: number;
  kind: string;
  mls?: string;
  gi?: string;
}

function decodeMsg(b: Uint8Array): mls.MLSMessage | undefined {
  try {
    return mls.decodeMlsMessage(b, 0)?.[0];
  } catch {
    return undefined;
  }
}

function treeOf(gi: mls.GroupInfo): mls.RatchetTree | undefined {
  const ext = gi.extensions.find((e) => e.extensionType === 'ratchet_tree' || (e.extensionType as unknown) === 2);
  if (!ext) return undefined;
  try {
    return decodeRatchetTree(ext.extensionData, 0)?.[0];
  } catch {
    return undefined;
  }
}

export function decodeGroupInfo(gi: string): mls.GroupInfo | undefined {
  try {
    const m = decodeMsg(unb64(gi));
    return m?.wireformat === 'mls_group_info' ? m.groupInfo : undefined;
  } catch {
    return undefined;
  }
}

/** The verified signer of a GroupInfo: a leaf of its own tree whose device certificate is valid. */
export async function groupInfoSigner(gi: mls.GroupInfo, cs: mls.CiphersuiteImpl): Promise<{ root: string; address: string; device: string } | undefined> {
  const tree = treeOf(gi);
  const node = tree?.[gi.signer * 2];
  if (!node || node.nodeType !== 'leaf') return undefined;
  const cert = certificateFromCredential(node.leaf.credential as never);
  if (!cert || !verifyDeviceCertificate(cert)) return undefined;
  if (cert.device !== b64(node.leaf.signaturePublicKey)) return undefined;
  try {
    if (!(await verifyGroupInfoSignature(gi, node.leaf.signaturePublicKey, cs.signature))) return undefined;
  } catch {
    return undefined;
  }
  return { root: fingerprint(unb64(cert.root)), address: cert.address, device: cert.device };
}

const builtOnOf = (m: mls.MLSMessage): bigint | undefined =>
  m.wireformat === 'mls_private_message' ? m.privateMessage.epoch : m.wireformat === 'mls_public_message' ? m.publicMessage.content.epoch : undefined;

/**
 * The node for log entry `e` (index `e.i`), or undefined when it creates no step anyone may follow:
 * no valid signed GroupInfo, a parent that isn't an earlier step, or an epoch that doesn't follow
 * the parent's. `hashes` are the entry hashes of the log so far. Adds the node to `br`.
 */
export async function addNode(br: Branches, e: EntryLike, hashes: readonly string[], cs: mls.CiphersuiteImpl): Promise<BranchNode | undefined> {
  if (br.nodes[e.i] || !e.gi) return br.nodes[e.i];
  const genesis = e.i === 0 && e.kind === 'genesis';
  if (!genesis && !(e.kind === 'commit' && e.mls)) return undefined;
  const gi = decodeGroupInfo(e.gi);
  if (!gi) return undefined;
  const groupId = b64(gi.groupContext.groupId);
  if (br.groupId !== undefined && br.groupId !== groupId) return undefined;
  if (!genesis && br.groupId === undefined) return undefined; // no genesis seen: nothing to hang it on
  const signer = await groupInfoSigner(gi, cs);
  if (!signer) return undefined;
  let admins: string[];
  try {
    admins = [...decodePolicy(gi.groupContext.extensions as never).admins].sort();
  } catch {
    return undefined;
  }
  const epoch = gi.groupContext.epoch;
  let p = -1;
  let linked = genesis;
  let external = false;
  if (!genesis) {
    const m = decodeMsg(unb64(e.mls!));
    const builtOn = m && builtOnOf(m);
    if (builtOn === undefined || epoch !== builtOn + 1n) return undefined;
    external = m!.wireformat === 'mls_public_message';
    const link = parentLinkOf(gi);
    if (link === 'bad') return undefined;
    if (link) {
      const pn = br.nodes[link.i];
      if (!pn || link.i >= e.i || hashes[link.i] !== link.h || pn.e !== String(builtOn)) return undefined;
      p = link.i;
      linked = true;
    } else {
      // Legacy entry: the newest earlier step that created the epoch it is built on.
      let best = -1;
      for (const k of Object.keys(br.nodes)) {
        const n = Number(k);
        if (n < e.i && n > best && br.nodes[k]!.e === String(builtOn)) best = n;
      }
      if (best < 0) return undefined;
      p = best;
    }
  }
  const g = b64(await sha256(unb64(e.gi))).slice(0, 16);
  for (const n of Object.values(br.nodes)) if (n.g === g) return undefined; // a copy, not a step
  const key = canonicalJson(admins);
  let a = br.sets.findIndex((s) => canonicalJson(s) === key);
  if (a < 0) a = br.sets.push(admins) - 1;
  if (genesis) br.groupId = groupId;
  const node: BranchNode = { p, e: String(epoch), r: signer.root, d: signer.address, a, g, ...(linked ? { l: 1 as const } : {}), ...(external ? { x: 1 as const } : {}) };
  br.nodes[e.i] = node;
  return node;
}

/** Children of each step, oldest first. */
export function kidsOf(br: Branches): Map<number, number[]> {
  const out = new Map<number, number[]>();
  const idx = Object.keys(br.nodes)
    .map(Number)
    .sort((a, b) => a - b);
  for (const i of idx) {
    const p = br.nodes[i]!.p;
    if (p < 0) continue;
    const l = out.get(p);
    if (l) l.push(i);
    else out.set(p, [i]);
  }
  return out;
}

/** The step and all its ancestors. */
export function ancestors(br: Branches, i: number): Set<number> {
  const out = new Set<number>();
  for (let n: number | undefined = i; n !== undefined && n >= 0 && br.nodes[n] && !out.has(n); n = br.nodes[n]!.p) out.add(n);
  return out;
}

export function adminsAt(br: Branches, i: number): string[] {
  const n = br.nodes[i];
  return n ? (br.sets[n.a] ?? []) : [];
}

/** Newest step in the subtree of `top` signed by one of `admins` (-1: none). */
export function newestAdminStep(br: Branches, kids: Map<number, number[]>, top: number, admins: ReadonlySet<string>): number {
  let best = -1;
  const stack = [top];
  while (stack.length) {
    const n = stack.pop()!;
    if (admins.has(br.nodes[n]!.r) && n > best) best = n;
    for (const k of kids.get(n) ?? []) stack.push(k);
  }
  return best;
}

/** Which child of `at` is the group: the only one, or the one an admin carried on most recently. undefined = undecided. */
export function decide(br: Branches, kids: Map<number, number[]>, at: number): number | undefined {
  const ks = kids.get(at) ?? [];
  if (ks.length <= 1) return ks[0];
  const admins = new Set(adminsAt(br, at));
  let best = -1;
  let win: number | undefined;
  for (const k of ks) {
    const m = newestAdminStep(br, kids, k, admins);
    if (m > best) {
      best = m;
      win = k;
    }
  }
  return win;
}

/** Follow the group from `from` to its newest step. `undecided`: stopped at a fork no admin settled. */
export function walk(br: Branches, kids: Map<number, number[]>, from: number): { head: number; undecided?: number } {
  let n = from;
  for (;;) {
    const ks = kids.get(n) ?? [];
    if (!ks.length) return { head: n };
    const next = decide(br, kids, n);
    if (next === undefined) return { head: n, undecided: n };
    n = next;
  }
}

/**
 * Where fork decisions start: the genesis when every step is linked, else the first linked step
 * signed by one of `trusted` (roots this reader trusts as admins). undefined: none yet.
 */
export function cutOf(br: Branches, trusted: ReadonlySet<string>): number | undefined {
  const idx = Object.keys(br.nodes)
    .map(Number)
    .sort((a, b) => a - b);
  // A group made with parent links: its first step after the genesis is linked (later unlinked
  // ones are someone's junk and get an inferred parent like any other).
  const first = idx.find((i) => i > 0);
  if (br.nodes[0] && (first === undefined || br.nodes[first]!.l)) return 0;
  for (const i of idx) {
    const n = br.nodes[i]!;
    if (i === 0 || !n.l || !trusted.has(n.r)) continue;
    return i;
  }
  return undefined;
}

/** Genesis admins: the creator, and whoever its rules named. */
export function genesisAdmins(br: Branches): string[] {
  return adminsAt(br, 0);
}
