// A person resets their key (lost recovery code and passkey): same address, new root key and
// directory. A new key in the directory proves nothing (whoever holds the GitHub account can
// publish one), so nobody's app acts on it by itself: it is reported, and a person's invite lets
// the new key in.
import { describe, expect, it } from 'vitest';
import * as mls from 'ts-mls';
import { MemoryWorld } from '../src/storage/index.js';
import { ciphersuite, encodePolicy, POLICY_EXTENSION, spacesRunByLostKeys, type Chat, type GroupEvent } from '../src/chat/index.js';
import { b64, jsonBytes } from '../src/util/codec.js';
import { sha256 } from '../src/util/bytes.js';
import { makeUser, texts, type TestUser } from './chat-helpers.js';

/** Their old key is gone: the directory and pre-keys start over with a new root. */
async function reset(w: MemoryWorld, u: TestUser) {
  w.directories.delete(u.address);
  w.preKeys.delete(u.address);
  return makeUser(w.session(u.address), u.address);
}

/** Read directories on every sync, as if the hour had passed. */
const fresh = (c: Chat) => ((c.opts as { directoryMaxAgeMs: number }).directoryMaxAgeMs = 0);
const of = <T extends GroupEvent['type']>(events: GroupEvent[], type: T) => events.filter((e) => e.type === type) as Extract<GroupEvent, { type: T }>[];

describe('key reset', () => {
  it('nothing happens by itself: the old key stays; inviting the new key swaps it in', async () => {
    const w = new MemoryWorld({ ownerManagedSpaces: true });
    const [bob, carol, dave] = [await makeUser(w.session('mem:bob'), 'mem:bob'), await makeUser(w.session('mem:carol'), 'mem:carol'), await makeUser(w.session('mem:dave'), 'mem:dave')];
    const g = await bob.chat.createGroup('group', 'Club');
    await g.inviteMany([carol.address, dave.address]);
    const [gc] = await carol.chat.acceptInvites();
    await dave.chat.acceptInvites();
    await g.sync();
    await gc!.sync();
    const oldDave = dave.identity.fingerprint;

    const dave2 = await reset(w, dave);
    fresh(bob.chat);
    fresh(carol.chat);
    const rb = await g.sync();
    expect(of(rb.events, 'key-reset')).toEqual([{ type: 'key-reset', fingerprint: oldDave, address: dave.address }]);
    expect(of(rb.events, 'left')).toEqual([]);
    expect(g.members().map((m) => m.address).sort()).toEqual([bob.address, carol.address, dave.address].sort());
    expect(g.active).toBe(true);
    expect((await bob.provider.channel.members(g.space)).active).toContain(dave.address);
    const rc = await gc!.sync();
    expect(of(rc.events, 'key-reset')).toEqual([{ type: 'key-reset', fingerprint: oldDave, address: dave.address }]);
    expect(of(rc.events, 'left')).toEqual([]);
    // Reported once.
    expect(of((await g.sync()).events, 'key-reset')).toEqual([]);
    expect(of((await g.sync()).events, 'left')).toEqual([]);

    // Inviting the new key needs a person to accept it first.
    await expect(g.invite(dave.address)).rejects.toMatchObject({ code: 'key_changed' });
    const look = await bob.registry.lookup(dave.address);
    expect(look.status).toBe('key-changed');
    if (look.status !== 'key-changed') return;
    await bob.registry.acceptKeyChange(dave.address, look.view);
    await g.invite(dave.address);
    const [gd2] = await dave2.chat.acceptInvites();
    expect(gd2).toBeDefined();
    await g.send({ t: 'text', body: 'welcome back' });
    expect(texts(await gd2!.sync())).toEqual(['welcome back']);
    expect(g.members().filter((m) => m.address === dave.address).map((m) => m.fingerprint)).toEqual([dave2.identity.fingerprint]);
    expect(of((await gc!.sync()).events, 'left')).toMatchObject([{ address: dave.address, by: { address: bob.address } }]);
  });

  it('inviting the new key before the cleanup ran takes the old key out first (a DM keeps its two seats)', async () => {
    const w = new MemoryWorld({ ownerManagedSpaces: true });
    const [bob, alice] = [await makeUser(w.session('mem:bob'), 'mem:bob'), await makeUser(w.session('mem:alice'), 'mem:alice')];
    const g = await bob.chat.startDm(alice.address);
    await alice.chat.acceptInvites();
    await g.sync();
    const alice2 = await reset(w, alice);
    const look = await bob.registry.lookup(alice.address);
    if (look.status !== 'key-changed') throw new Error('expected a key change');
    await bob.registry.acceptKeyChange(alice.address, look.view);
    const old = alice.identity.fingerprint;
    await g.invite(alice.address);
    expect(g.members().map((m) => m.fingerprint)).not.toContain(old);
    const [ga2] = await alice2.chat.acceptInvites();
    await ga2!.send({ t: 'text', body: 'new key here' });
    expect(texts(await g.sync())).toEqual(['new key here']);
    expect(g.members().map((m) => m.fingerprint).sort()).toEqual([bob.identity.fingerprint, alice2.identity.fingerprint].sort());
  });

  it('when the only admin resets, the group goes on (nobody can manage it), and the new key finds it to delete', async () => {
    const w = new MemoryWorld({ ownerManagedSpaces: true });
    const [bob, carol, dave] = [await makeUser(w.session('mem:bob'), 'mem:bob'), await makeUser(w.session('mem:carol'), 'mem:carol'), await makeUser(w.session('mem:dave'), 'mem:dave')];
    const g = await bob.chat.createGroup('group', 'Club');
    await g.inviteMany([carol.address, dave.address]);
    const [gc] = await carol.chat.acceptInvites();
    const [gd] = await dave.chat.acceptInvites();
    await g.sync();
    await gc!.sync();
    await gd!.sync();
    // A group bob is in but doesn't run: not his to delete.
    const other = await carol.chat.createGroup('group', 'Carol’s');
    await other.invite(bob.address);
    await bob.chat.acceptInvites();

    const bob2 = await reset(w, bob);
    fresh(carol.chat);
    fresh(dave.chat);
    for (const x of [gc!, gd!]) {
      const r = await x.sync();
      expect(of(r.events, 'key-reset')).toEqual([{ type: 'key-reset', fingerprint: bob.identity.fingerprint, address: bob.address }]);
      expect(of(r.events, 'admins-reset')).toEqual([]);
      expect(x.active).toBe(true);
      expect(x.endedByReset).toBe(false);
    }
    // The members still talk (and so would the old key, if it was really bob's).
    await gc!.send({ t: 'text', body: 'still here' });
    expect(texts(await gd!.sync())).toEqual(['still here']);
    // In carol's own group, nothing happens by itself either.
    const ro = await other.sync();
    expect(of(ro.events, 'left')).toEqual([]);

    expect(await spacesRunByLostKeys(bob2.provider, bob.address, bob2.identity.fingerprint)).toEqual([g.space]);
    // Before the reset, the same check finds nothing to delete.
    expect(await spacesRunByLostKeys(bob.provider, bob.address, bob.identity.fingerprint)).toEqual([]);
  });

  it('with a second admin left, the group goes on', async () => {
    const w = new MemoryWorld({ ownerManagedSpaces: true });
    const [bob, carol] = [await makeUser(w.session('mem:bob'), 'mem:bob'), await makeUser(w.session('mem:carol'), 'mem:carol')];
    const g = await bob.chat.createGroup('group');
    await g.invite(carol.address);
    const [gc] = await carol.chat.acceptInvites();
    await g.setPolicy({ ...g.policy, admins: [bob.identity.fingerprint, carol.identity.fingerprint] });
    await gc!.sync();
    await reset(w, bob);
    fresh(carol.chat);
    const r = await gc!.sync();
    expect(of(r.events, 'admins-reset')).toEqual([]);
    expect(of(r.events, 'left')).toEqual([]);
    expect(gc!.active).toBe(true);
  });

  it("a member's made-up GroupInfo (old key as the only admin) doesn't get a group someone still runs deleted", async () => {
    const w = new MemoryWorld({ ownerManagedSpaces: true });
    const [bob, carol, dave] = [await makeUser(w.session('mem:bob'), 'mem:bob'), await makeUser(w.session('mem:carol'), 'mem:carol'), await makeUser(w.session('mem:dave'), 'mem:dave')];
    const g = await bob.chat.createGroup('group');
    await g.inviteMany([carol.address, dave.address]);
    const [gc] = await carol.chat.acceptInvites();
    const [gd] = await dave.chat.acceptInvites();
    await g.setPolicy({ ...g.policy, admins: [bob.identity.fingerprint, carol.identity.fingerprint] });
    for (const x of [gc!, gd!, g]) await x.sync();
    // dave (no admin) writes a commit entry whose GroupInfo says bob alone runs the group, at a
    // later epoch, signed by dave's own device.
    const cs = await ciphersuite();
    const ds = (gd as unknown as { state: mls.ClientState }).state;
    const exts = ds.groupContext.extensions.filter((e) => (e.extensionType as unknown) !== POLICY_EXTENSION);
    const forged = { ...ds, groupContext: { ...ds.groupContext, epoch: ds.groupContext.epoch + 5n, extensions: [...exts, encodePolicy({ ...gd!.policy, admins: [bob.identity.fingerprint] }) as never] } };
    const gi = await mls.createGroupInfoWithExternalPubAndRatchetTree(forged as mls.ClientState, [], cs);
    const raw = await dave.provider.orderedLog.read(g.space, 0);
    const prev = b64(await sha256(raw[raw.length - 1]!));
    const entry = { v: 1, i: raw.length, prev, kind: 'commit', epoch: String(forged.groupContext.epoch), mls: b64(new Uint8Array([1, 2, 3])), gi: b64(mls.encodeMlsMessage({ wireformat: 'mls_group_info', version: 'mls10', groupInfo: gi })) };
    expect(await dave.provider.orderedLog.append(g.space, raw.length, jsonBytes(entry))).toBe('ok');

    const bob2 = await reset(w, bob);
    expect(await spacesRunByLostKeys(bob2.provider, bob.address, bob2.identity.fingerprint)).toEqual([]);
  });

  it('a device of a key reset elsewhere stops changing the group', async () => {
    const w = new MemoryWorld({ ownerManagedSpaces: true });
    const [bob, carol] = [await makeUser(w.session('mem:bob'), 'mem:bob'), await makeUser(w.session('mem:carol'), 'mem:carol')];
    const g = await bob.chat.createGroup('group');
    await g.invite(carol.address);
    await carol.chat.acceptInvites();
    await g.sync();
    await reset(w, carol);
    fresh(bob.chat);
    // bob's old device, still running after bob reset on another device: it removes nobody.
    await reset(w, bob);
    const before = g.members().length;
    await g.sync();
    expect(g.members().length).toBe(before);
  });
});
