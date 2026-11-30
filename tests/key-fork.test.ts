/**
 * Key forks on purpose (audit B6): a member with a modified app writes steps that would split the
 * group's keys. Members judge steps built on their own; nobody follows a step from another branch
 * unless an admin is on it; joiners wait while a fork is unsettled; an admin's app settles it.
 */
import { describe, expect, it } from 'vitest';
import * as mls from 'ts-mls';
import { MemoryWorld } from '../src/storage/index.js';
import { ciphersuite, parentExtension, type Group } from '../src/chat/index.js';
import { b64, jsonBytes } from '../src/util/codec.js';
import { sha256 } from '../src/util/bytes.js';
import { makeUser, addDevice, texts, type TestUser } from './chat-helpers.js';

type Meta = { logNext: number; lastHash: string; space: string; head?: number; hashes: string[]; splitSeen?: string[] };
const I = (g: Group) => g as unknown as { state: mls.ClientState; meta: Meta };

async function three() {
  const w = new MemoryWorld({ claimOnce: false });
  const bob = await makeUser(w.session('mem:bob'), 'mem:bob');
  const carol = await makeUser(w.session('mem:carol'), 'mem:carol');
  const dave = await makeUser(w.session('mem:dave'), 'mem:dave');
  const g = await bob.chat.createGroup();
  await g.invite(carol.address);
  await g.invite(dave.address);
  const [gc] = await carol.chat.acceptInvites();
  const [gd] = await dave.chat.acceptInvites();
  for (const x of [g, gc!, gd!, g]) await x.sync();
  return { w, bob, carol, dave, g, gc: gc!, gd: gd! };
}

const giB64 = (gi: mls.GroupInfo) => b64(mls.encodeMlsMessage({ wireformat: 'mls_group_info', version: 'mls10', groupInfo: gi }));

/**
 * A modified app's step built on `g`'s current one that nobody can open (its ciphertext is
 * broken), with a valid signed GroupInfo linked to that step. `base`: build on that state and
 * log entry instead (carrying on with a branch). Returns its index and the state its GroupInfo is of.
 */
async function brokenStep(g: Group, base?: { state: mls.ClientState; at: number }) {
  const cs = await ciphersuite();
  if (!base) await g.sync();
  const { meta } = I(g);
  const raw = await g.chat.provider.orderedLog.read(meta.space, 0);
  const at = base?.at ?? meta.head!;
  const res = await mls.createCommit({ state: base?.state ?? I(g).state, cipherSuite: cs }, { extraProposals: [], ratchetTreeExtension: true });
  if (res.commit.wireformat !== 'mls_private_message') throw new Error('expected a private commit');
  const ct = res.commit.privateMessage.ciphertext;
  ct[ct.length - 5]! ^= 0xff;
  const gi = await mls.createGroupInfoWithExternalPubAndRatchetTree(res.newState, [parentExtension({ i: at, h: b64(await sha256(raw[at]!)) })], cs);
  const i = raw.length;
  const entry = { v: 1, i, prev: b64(await sha256(raw[i - 1]!)), kind: 'commit', epoch: String(res.newState.groupContext.epoch), mls: b64(mls.encodeMlsMessage(res.commit)), gi: giB64(gi) };
  expect(await g.chat.provider.orderedLog.append(meta.space, i, jsonBytes(entry))).toBe('ok');
  return { at: i, state: res.newState };
}

/** The B6 trick: steps made in private, only the last one posted, claiming an epoch the log never reached. */
async function madeUpNewerStep(g: Group) {
  const cs = await ciphersuite();
  await g.sync();
  const { meta } = I(g);
  let st = I(g).state;
  let last: mls.CreateCommitResult | undefined;
  for (let k = 0; k < 3; k++) {
    last = await mls.createCommit({ state: st, cipherSuite: cs }, { extraProposals: [], ratchetTreeExtension: true });
    st = last.newState;
  }
  const gi = await mls.createGroupInfoWithExternalPubAndRatchetTree(st, [], cs);
  const entry = { v: 1, i: meta.logNext, prev: meta.lastHash, kind: 'commit', epoch: String(st.groupContext.epoch), mls: b64(mls.encodeMlsMessage(last!.commit)), gi: giB64(gi) };
  expect(await g.chat.provider.orderedLog.append(meta.space, meta.logNext, jsonBytes(entry))).toBe('ok');
}

/** Sync twice: a changed log is reported when a second read still shows it (the first throws). */
async function syncSeeing(g: Group) {
  await expect(g.sync()).rejects.toMatchObject({ code: 'rewrite_detected' });
  return g.sync();
}

async function canTalk(groups: Group[]) {
  for (const [k, sender] of groups.entries()) {
    const body = `hello from ${k} ${Math.random()}`;
    await sender.send({ t: 'text', body });
    for (const other of groups) if (other !== sender) expect(texts(await other.sync())).toContain(body);
  }
}

async function invitee(w: MemoryWorld, name: string) {
  return makeUser(w.session(`mem:${name}`), `mem:${name}`);
}

describe('key forks on purpose', () => {
  it('a made-up newer step is ignored by everyone: nobody jumps to it', async () => {
    const { g, gc, gd } = await three();
    const epoch = g.epoch;
    await madeUpNewerStep(gc);
    for (const x of [g, gd]) {
      const r = await x.sync();
      expect(r.events.some((e) => e.type === 'moved')).toBe(false);
    }
    expect(g.epoch).toBe(epoch);
    await canTalk([g, gd]);
  });

  it('a step nobody can open is healed, not followed; the admin settles it and a joiner then joins the real branch', async () => {
    const { w, g, gc, gd } = await three();
    const erin = await invitee(w, 'erin');
    await g.invite(erin.address); // the ticket names the step the group is at now
    await brokenStep(gc);
    // dave (not an admin) sees it first: he can't open it, so he heals on his own step.
    const rd = await gd.sync();
    expect(rd.events.some((e) => e.type === 'moved')).toBe(false);
    // Two steps on one: no admin has spoken, so a joiner waits rather than guess.
    await expect(erin.chat.acceptInvites()).rejects.toMatchObject({ code: 'unsafe_join' });
    // bob (the admin) can't open it either, follows dave's heal, and settles the fork.
    await g.sync();
    await gd.sync();
    const [ge] = await erin.chat.acceptInvites();
    expect(ge).toBeDefined();
    for (const x of [g, gd, ge!, g, gd]) await x.sync();
    await canTalk([g, gd, ge!]);
  });

  it('forking again is reported as a split, and the admin can remove that person', async () => {
    const { carol, g, gc, gd } = await three();
    const first = await brokenStep(gc);
    for (const x of [gd, g, gd]) await x.sync();
    const events: string[] = [];
    // carol carries on with her branch after bob settled it.
    await brokenStep(gc, first);
    for (const x of [gd, g]) for (const e of (await x.sync()).events) if (e.type === 'split') events.push(`${e.address}`);
    expect(events).toContain(carol.address);
    expect(g.splitters().map((m) => m.address)).toEqual([carol.address]);
    await g.removeSplitter(carol.identity.fingerprint);
    await gd.sync();
    expect(gd.members().map((m) => m.address)).not.toContain(carol.address);
    expect(g.policy.banned.map((b) => b.root)).toContain(carol.identity.fingerprint);
    await canTalk([g, gd]);
  });

  it('a one-off fork is settled without naming anyone', async () => {
    const { g, gc, gd } = await three();
    await brokenStep(gc);
    const all: string[] = [];
    for (const x of [gd, g, gd, g]) for (const e of (await x.sync()).events) all.push(e.type);
    expect(all).not.toContain('split');
  });

  it('a device left on its own branch moves to the admins\u2019 and sends again what it sent there', async () => {
    const { g, gc, gd } = await three();
    // dave's app wrongly rejects carol's next step and heals on its own: two branches, neither an admin's.
    const gdi = gd as unknown as { applyEntry: (e: { kind: string }, out: { events: unknown[] }, n?: unknown) => Promise<void>; meta: { needsHeal: boolean } };
    const orig = gdi.applyEntry.bind(gd);
    let done = false;
    gdi.applyEntry = async (e, out, n) => {
      if (!done && e.kind === 'commit') {
        done = true;
        gdi.meta.needsHeal = true;
        return;
      }
      return orig(e, out, n);
    };
    await gc.rotate();
    await gd.sync();
    await gd.send({ t: 'text', body: 'sent on my own branch' });
    // bob takes carol's step (it came first) and settles the fork; dave moves and sends again.
    await g.sync();
    const r = await gd.sync();
    expect(r.events).toContainEqual({ type: 'moved', resent: 1 });
    expect(texts(await g.sync())).toContain('sent on my own branch');
    expect(texts(await gc.sync())).toContain('sent on my own branch');
    await canTalk([g, gc, gd]);
  });
});

describe('history rewrites', () => {
  async function rewritten() {
    const s = await three();
    await s.g.send({ t: 'text', body: 'before' });
    for (const x of [s.gc, s.gd]) await x.sync();
    const log = s.w.spaces.get(s.g.space)!.log;
    const at = log.length - 1;
    const original = log[at]!;
    s.w.rewriteLog(s.g.space, at, jsonBytes({ v: 1, i: at, prev: 'x', kind: 'commit', epoch: '1' }));
    return { ...s, at, original };
  }

  it('members stop following and say so; messages still work; the admin puts it back from its copy', async () => {
    const { g, gc, gd, at } = await rewritten();
    for (const x of [g, gc, gd]) expect((await syncSeeing(x)).events).toContainEqual({ type: 'history-rewritten', at });
    expect(gd.historyRewritten).toBe(true);
    await gd.send({ t: 'text', body: 'still here' });
    expect(texts(await g.sync())).toContain('still here');
    await g.repairHistory();
    expect(g.historyRewritten).toBe(false);
    for (const x of [gc, gd]) expect((await x.sync()).events).toContainEqual({ type: 'history-restored' });
    await canTalk([g, gc, gd]);
  });

  it('an older entry changed is found by the full check', async () => {
    const s = await three();
    await s.g.rotate();
    for (const x of [s.gc, s.gd]) await x.sync();
    s.w.rewriteLog(s.g.space, 1, jsonBytes({ v: 1, i: 1, prev: 'x', kind: 'commit', epoch: '1' }));
    // A fresh session (the app reopened) checks the whole log once.
    const again = await (await import('../src/chat/index.js')).Chat.open((s.dave.chat as unknown as { opts: never }).opts);
    const gd2 = again.groups.get(s.gd.id)!;
    expect((await syncSeeing(gd2)).events).toContainEqual({ type: 'history-rewritten', at: 1 });
  });

  it("a joiner whose invite names a step the log no longer holds doesn't join", async () => {
    const { w, g } = await three();
    const erin = await invitee(w, 'erin');
    await g.invite(erin.address);
    const log = w.spaces.get(g.space)!.log;
    const at = I(g).meta.head!;
    log[at] = jsonBytes({ v: 1, i: at, prev: 'x', kind: 'commit', epoch: '1' });
    await expect(erin.chat.acceptInvites()).rejects.toMatchObject({ code: 'unsafe_join' });
  });
});

describe('a new browser of a member', () => {
  it('joins from the checkpoint its other browser saw, and waits while a fork after it is unsettled', async () => {
    const { bob, g, gc, gd } = await three();
    const cp = g.checkpoint()!;
    expect(cp.i).toBe(I(g).meta.head);
    await brokenStep(gc);
    await gd.sync(); // dave heals: a fork no admin settled yet
    const second = await addDevice(bob as TestUser);
    await expect(second.chat.join(g.space, { checkpoint: cp })).rejects.toMatchObject({ code: 'unsafe_join' });
    await g.sync(); // bob's first browser settles it
    const g2 = await second.chat.join(g.space, { checkpoint: cp });
    expect(g2).toBeDefined();
    for (const x of [g, gd, g2!, g, gd]) await x.sync();
    await canTalk([g2!, gd]);
  });
});

describe('groups from before parent links', () => {
  it('a device without the tree of steps builds it from the log once and carries on', async () => {
    const { g, gc, gd } = await three();
    await g.rotate();
    for (const x of [gc, gd]) await x.sync();
    const head = I(gd).meta.head;
    const m = I(gd).meta as Meta & { branches?: unknown };
    delete m.branches;
    delete m.head;
    await gd.sync();
    expect(I(gd).meta.head).toBe(head);
    await canTalk([g, gc, gd]);
  });
});
