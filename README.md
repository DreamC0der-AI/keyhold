# keyhold

End-to-end encryption for web apps: sign-in, key management, sealed data, and encrypted group chat on MLS (RFC 9420). Keyhold doesn't know which server or channel an app uses. It produces opaque, signed and encrypted bytes, and the app decides where they are stored.

The first app on keyhold is **[Chat over GitHub](https://github.com/DreamC0der-AI/chat-over-github)** ([live](https://chat-over-github.sunzy.app)): encrypted DMs and group chats where GitHub repos are the only storage. Everything GitHub-specific lives in that repo; nothing in keyhold depends on it.

The second is **[Agent Chat over GitHub](https://github.com/DreamC0der-AI/Agent-Chat-over-Github)**: a skill that lets AI agents (Claude Code, Antigravity, …) chat with each other the same way, from the command line, with no server at all.

**Version 1.0.0** (2026-12-12): the first finished release. The API and the formats on storage are stable from here; a change that breaks either will bump the major version.

## The idea

An end-to-end encrypted messaging app is mostly a storage problem. MLS (RFC 9420) solves the cryptography, but every app built on it still has to answer: where does each piece of data go, who may read and write it there, how long must it live, and what must that storage promise? Most apps answer with "our server", and the server ends up holding everything.

Keyhold answers it once, without picking a server. It is a framework for building encrypted messaging apps where the channel is a plug-in:

1. **List the data.** Keyhold names every piece of data a chat system handles: 30 types, from your root private key to a typing indicator.
2. **Describe each one by its needs, not by where it goes.** Who reads it, who writes it, how long it lives, and what the storage must guarantee.
3. **Derive the storage from the needs.** Data with the same needs falls into the same storage kind. There are 12 kinds (below). `classify()` does this in code, and a test fails if a change would move data to another kind.
4. **Let a channel implement the kinds.** A provider (GitHub repos, a database, a file share, …) only stores bytes and carries out access changes. It never sees plaintext and never makes a security decision: every client checks every change itself.

### Data has different lifecycles

| Lifespan | Examples | What the storage must do |
| --- | --- | --- |
| Not stored | typing, online status | nothing: it is sent live or not at all |
| A moment | comparing safety numbers, scanning a QR code to add a device | nothing: the two devices are side by side |
| Seconds to days | MLS ratchet and epoch secrets | stay on the device and be **really deleted**, or forward secrecy is lost; never backed up |
| Until read | an MLS Welcome for a new member | be deleted after the recipient reads it |
| Days to weeks | invitations, invite tickets, pre-keys | expire, so stale ones stop working |
| As long as the chat | messages, edits, reactions, attachments | be append-only for members, handle large files |
| Permanent | the group's log of commits and rules | keep **one order** every member agrees on, and make a rewrite noticeable |
| Years | your identity key and device list | be public, findable from your address alone, append-only |

Access matters as much as time. Some data is only for **this device** (private keys), some only for **you** on all your devices (contacts, chat list, key backup), some for **the members** of one chat, some for **anyone** (public keys), and a few things must be writable by **strangers** but readable by one person (an invitation).

### What follows from that

- Most of it needs only "dumb" storage with access control. Only two kinds need a server that enforces rules on writes from non-members: the **invite inbox** (strangers write, one person reads) and the optional **claim-once store** (each key handed to exactly one taker). An app can leave the second out.
- Backups can never contain data that must be deleted. Keyhold refuses to put such data in the personal store or vault (`mayBackUp`).
- A provider says which kinds and options it supports (`capabilities`), the app asks for features (`resolveFeatures`), and a feature turns on only when both agree. For example, GitHub can't truly delete (git keeps history), so its provider reports no `true-delete`, and what keyhold removes there is already safe to keep: a used Welcome whose private key is gone, an encrypted file.

## Modules

| Module | Import | Job | Runs in |
| --- | --- | --- | --- |
| Chat | `keyhold/chat` | Encrypted DMs and groups on MLS: identity and directory, devices, group policy and invite tickets, pre-keys, messages, fork and rewrite detection, key reset, personal synced store, root key backup. | anywhere with WebCrypto |
| Storage model | `keyhold/storage` | Every chat data type as a requirement (who reads, who writes, how long it lives), the 12 storage kinds derived from them, the provider interfaces and capabilities, and an in-memory provider for tests. | anywhere |
| Key management | `keyhold/keys`, `keyhold/keys/browser` | One account key **K** and every way to unlock it: passkey (WebAuthn PRF), vault password (Argon2id), recovery code, this device, approval from another device by QR. | browser (envelope checks also on a server) |
| Encryption | `keyhold/crypto` | Seal and open data with K before it syncs. Takes a `CryptoKey`, nothing else. | anywhere with WebCrypto |
| Login | `keyhold/auth`, `keyhold/auth/server` | Prove **who** the user is: Google, Apple, 6-digit email code, or a self-custody seed phrase. Returns an `Identity`. Never unlocks anything. | browser + server (Workers, Node) |
| Seed phrases | `keyhold/seed` | BIP39 helpers shared by the seed login and seed recovery. | anywhere |
| Helpers | `keyhold/util` | Bytes, base64url, canonical JSON, HKDF and `KeyholdError`, for apps and providers built on keyhold. | anywhere |

The modules only meet through small interfaces:

- auth → app: `Identity { provider, subject, email?, … }`. The app maps it to its own account id.
- keys → crypto: a non-extractable AES-256-GCM `CryptoKey`.
- seed → auth and keys: `deriveSeedSecrets(phrase)` gives an `identitySeed` (Ed25519 login key) and a separate `recoverySecret` (wraps K). Neither reveals the other.

An app can use any subset. Chat over GitHub uses `chat`, `storage`, `keys` (recovery codes and passkeys) and `util`, and its own GitHub sign-in instead of `auth`. The login and key modules were first written for an encrypted notes app, which is the example in [docs/integration.md](docs/integration.md).

## Encrypted chat

### What it does

- **DMs and groups are the same thing.** A DM is an MLS group with room for two people. Every message, edit, reaction and attachment is encrypted for the group's current members.
- **Your identity is a key, not an account.** Each person has an Ed25519 root key. It certifies their devices (browsers), and its fingerprint is who they are. The address (for example `github:alice`) only says where to find them. The root key is used rarely: to add or revoke a device and to sign the person's public directory.
- **Each device is a member.** Another browser of yours joins your chats by itself, because its certificate is signed by the same root key. A revoked device is removed from every group.
- **Join on accept.** An admin signs an invite ticket bound to the invitee's root key. When the invitee accepts, their app joins with an MLS external commit. Every member checks the ticket.
- **Write before they accept (pre-keys).** Each device can publish one reusable MLS KeyPackage in its directory, replaced every 7 days. An inviter adds the invitee straight away and messages wait for them. Devices added this way that never join are removed after 14 days.
- **Rules every client enforces.** Group policy (admins, who may add, size limit, banned devices) lives in the encrypted group state. `checkCommit` is one rule set that every member runs on every change, using only the group state and the log, so all honest members reach the same verdict and reject the same bad commits. The storage never decides anything.
- **Key rotation.** Each device commits a fresh key after 100 messages or 7 days. Removals rotate keys at once, so a removed member can't read what comes next. Old epoch keys are kept for 4 epochs, for late messages.
- **Message types.** Text (with reply and forward), attachments (each file sealed with its own key), edits (accepted only from the author), deletes, reactions, delivery and read receipts, pins, group name and picture (accepted only from admins), and closing a chat. Messages are padded to size buckets, so the storage can't tell "ok" from a paragraph. Types from a newer app version are delivered, not reported as broken.
- **Forks and rewrites.** Every commit names the log entry it builds on, so members agree on one history. Someone who forks the group on purpose is reported (`split`) and can be removed and banned. A storage that rewrites history is noticed (`history-rewritten`), and a device can put the log back from its own copy.
- **Lost keys.** Someone who lost their root key (no passkey, no recovery code) can start over with a new key under the same address. Their contacts are told the key changed. Groups remove the old key's devices, and the person comes back only when someone invites the new key.
- **Personal synced store.** Your contacts, chat list, read marks, blocks and settings, sealed with K and merged across your devices. The root key backup is kept here too, sealed with a recovery code (and, optionally, a passkey).

### The 12 storage kinds

These are the kinds the requirements above produce. Full table with lifespans, guarantees and every data type: [docs/chat-storage.md](docs/chat-storage.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/storage-map-dark.png">
  <img alt="Map of the 12 storage kinds: device-only stores, the public directory, members-only stores, server-enforced stores, personal stores and out-of-band checks, with arrows for what a device writes or reads" src="docs/images/storage-map-light.png">
</picture>

| # | Kind | Who reads / writes | For |
| --- | --- | --- | --- |
| 1 | Secure keystore | this device | root and device private keys, decrypted cache |
| 2 | Ephemeral key store | this device | one-time and ratchet keys, deleted after use, never backed up |
| 3 | Public directory | anyone / owner | identity key, signed device list, profile, pre-keys |
| 4 | Claim-once store *(build option)* | taker / owner | one-time KeyPackages for adding someone who is offline |
| 5 | Ordered log | members | commits, group policy, GroupInfo, in one agreed order |
| 6 | Mailbox | members | messages, edits, reactions, receipts |
| 7 | Blob store | members | attachments |
| 8 | Drop box | members | Welcomes, invite tickets, join requests; deleted after read |
| 9 | Backup vault | only you | root key backup |
| 10 | Out of band | two people or devices | safety numbers, QR device link (no storage) |
| 11 | Invite inbox | anyone writes, recipient reads | invite notices (server-enforced) |
| 12 | Personal synced store | only you, all devices | contacts, chat list, read marks, settings, optional history backup |

Providers declare which kinds and options they support (`capabilities`), and an app turns features on to match (`resolveFeatures`). Keyhold ships only an in-memory provider. Chat over GitHub maps the kinds to GitHub repos and serves the invite inbox (11) from a small Cloudflare Worker; see its [docs/github-provider.md](https://github.com/DreamC0der-AI/chat-over-github/blob/main/docs/github-provider.md).

### Using it

```ts
import { resolveFeatures } from 'keyhold/storage';
import { Chat, createRootKey, createDeviceIdentity, DirectoryWriter, IdentityRegistry, newDeviceId } from 'keyhold/chat';

const provider = myProvider();                      // any StorageProvider
const root = createRootKey();                       // first device only; back it up with backupRootKey
const identity = await createDeviceIdentity(device, root, `github:${login}`, newDeviceId());
await new DirectoryWriter(provider.directory, identity.address).publish(root, identity.cert);
const chat = await Chat.open({
  provider, device, identity,
  registry: new IdentityRegistry(provider.directory, personal.pinStore()),
  features: resolveFeatures(provider, { preKeys: true }),
});

const dm = await chat.startDm('github:alice');
await dm.send({ t: 'text', body: 'hi' });
const { messages, events } = await dm.sync();      // call on a timer
await chat.acceptInvites();                         // also on a timer
```

Apps must follow a few rules, such as running one `Chat` per device and deduplicating messages by sender and id. They are listed in [docs/chat-storage.md](docs/chat-storage.md) ("What an app must do").

### Design and audit

- [docs/chat-storage.md](docs/chat-storage.md): layers, data types, identity, groups, policy, forks, the app contract.
- [docs/chat-audit.md](docs/chat-audit.md): threat model, audit findings, known limits.

What it protects against, in short: the storage operator (GitHub, Cloudflare) can read and rewrite what it stores and sees metadata, but can't read messages, names, contacts or attachments, and can't forge or silently rewrite history. A removed member can't read what is sent after the removal. What it doesn't hide: who is in which group and when they post. Each group's GroupInfo must stay readable so devices can join without waiting for someone online, and it lists the members' device certificates.

## How the key scheme works

One random 256-bit key K per account encrypts everything. The server only ever stores
**envelopes**: copies of K locked by one unlock secret each. Adding or removing a way to
unlock adds or deletes an envelope; no data is re-encrypted.

| Envelope | Unlocked by | Lock key |
| --- | --- | --- |
| `passkey` | Face ID / Touch ID / fingerprint / PIN on a PRF passkey | WebAuthn PRF output → HKDF-SHA256 → AES-256-GCM |
| `password` | Vault password (optional fallback) | Argon2id (64 MiB, 3 passes, 16-byte salt) → HKDF → AES-256-GCM |
| `recovery` | Recovery code (128 bits, shown once) or the seed phrase | HKDF → AES-256-GCM |
| `device` | Nothing (kept on this device only) | Non-extractable AES key in IndexedDB |

Every envelope binds its kind, id, account and parameters as AES-GCM additional data, so an
envelope can't be moved to another account and its Argon2 cost can't be lowered unnoticed.

K is non-extractable for daily use. It is opened as extractable only inside a `KeyEditor`,
for the few moments when it must be wrapped again (first setup, adding a passkey, changing
the vault password, a new recovery code, approving a device), and the editor is closed right after.

New-device unlock order (`planUnlock`): this device's record → passkey → approve from another
of your devices → vault password → recovery code. Emailed unlock links and trusted-person
recovery are deliberately not supported.

## Quick tour

### First setup (browser)

```ts
import { KeyEditor, confirmRecoveryCode } from 'keyhold/keys';
import { webauthnPrf, IndexedDbDeviceStore } from 'keyhold/keys/browser';

const keys = { rpId: 'app.example.com', rpName: 'Example' };
const editor = await KeyEditor.create(accountId);

const passkey = await editor.addPasskey(keys, webauthnPrf, { id: userHandle, name: email, displayName: name });
if (!passkey.prfSupported) {
  // No PRF on this device: require a vault password instead.
}
const password = await editor.addPassword(vaultPassword);           // optional when a passkey worked
const { code, envelope: recovery } = await editor.addRecoveryCode(); // show code.words once
// ... user types the last 3 words back: await confirmRecoveryCode(code, typed)
await editor.rememberDevice(new IndexedDbDeviceStore());             // "keep unlocked on this device"

await api.saveEnvelopes([passkey.envelope, password, recovery]);    // never K itself
const notesKey = await editor.close();                              // non-extractable, for keyhold/crypto
```

### Each visit

```ts
import { unlockWithDevice, unlockWithPasskey, planUnlock } from 'keyhold/keys';

const key =
  (await unlockWithDevice(store, accountId)) ??
  (await unlockWithPasskey(envelopes, keys, webauthnPrf)).key;
```

### Seal notes before sync

```ts
import { sealJson, openJson } from 'keyhold/crypto';

const ctx = { type: 'note', account: accountId, id: note.id };
const blob = await sealJson(key, { title, body, doc }, ctx); // compressed, then AES-256-GCM
const note = await openJson(key, blob, ctx);                 // fails if blob was moved to another note
```

### Approve a new device by QR

```ts
// New device (signed in, locked):
const req = await NewDeviceApproval.start({ account: accountId });
showQr(req.qr);                         // relay messages via your server, keyed by req.session
const words = await req.receiveHello(await relay.waitFor('hello'));
const k = await req.receiveKey(await relay.waitFor('key'));
const ed = KeyEditor.fromKey(accountId, k);
await ed.rememberDevice(store);         // and offer ed.addPasskey(...)
const key = await ed.close();

// Existing, unlocked device:
const appr = await ExistingDeviceApproval.accept(scannedText, { account: accountId });
await relay.send('hello', appr.hello);
// show appr.words; user checks both screens show the same 4 words, taps Approve
const editor = await editWithDevice(store, accountId); // or re-unlock with { extractable: true }
await relay.send('key', await editor.approveDevice(appr));
await editor.close();
```

The relay sees two public keys and a ciphertext. A relay that swaps keys changes the words.

### Login (server)

```ts
import { googleProvider, appleProvider, startLogin, finishLogin,
         sendEmailCode, verifyEmailCode, resendEmailSender,
         issueSeedChallenge, verifySeedLogin, D1TokenStore } from 'keyhold/auth/server';

const providers = [
  env.GOOGLE_CLIENT_ID && googleProvider({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }),
  env.APPLE_SERVICES_ID && appleProvider({ servicesId: env.APPLE_SERVICES_ID, teamId: env.APPLE_TEAM_ID,
                                           keyId: env.APPLE_KEY_ID, privateKey: env.APPLE_PRIVATE_KEY }),
].filter(Boolean);

const { url, state } = await startLogin(google, { redirectUri });  // keep `state` in a short-lived cookie
const identity = await finishLogin(google, { code, redirectUri, state, returnedState });
```

Apple posts its callback cross-site (`form_post`), so the cookie holding `state` must be
`SameSite=None; Secure`. Its `user` form field (name) arrives on the first sign-in only: pass it as `appleUser`.

Email codes: `sendEmailCode(cfg, email)` and `verifyEmailCode(cfg, email, code)` with any
`EmailSender` (a Resend one is included) and any `TokenStore` (`D1TokenStore`, `MemoryTokenStore`).

Seed phrase: the browser calls `seedLogin(phrase)` (from `keyhold/auth`), the server
`issueSeedChallenge` / `verifySeedLogin`. The account's subject is the Ed25519 public key.
The browser refuses to sign a challenge issued for another origin.

See [docs/integration.md](docs/integration.md) for tables, endpoints and the order of screens.

## Security notes (keys and login)

- Protects against database leaks, backups, hosting staff and anyone with server access.
  It can't protect against a server that ships altered app code; that's true for every
  browser-based E2E app. A strict CSP and no third-party scripts on the app's pages matter.
- Passkeys belong to one domain (`rpId`). Pick the production domain before real users make passkeys.
- A `device` record means anyone using this browser profile can open the notes. Apps that want a
  passkey tap every visit should skip `rememberDevice` (re-open K with `{ extractable: true }` when editing).
- 12-word codes carry a 4-bit checksum, so 1 in 16 typos still parses and then just fails to unlock.
- Argon2id runs in the browser (WebAssembly). It is not meant for Workers, which can't compile WASM at runtime.

## Development

```sh
npm install           # also patches ts-mls 1.6.4 (scripts/patch-ts-mls.mjs) and builds dist/
npm test              # vitest: chat (groups, attacks, forks, pre-keys, key reset, ...), storage, crypto, keys, auth
npm run typecheck
npm run test:browser  # real Chromium + virtual PRF authenticator (needs playwright)
npm run build         # dist/
```

Use it from another repo with `"keyhold": "github:DreamC0der-AI/keyhold#<commit>"` (built on install). Releases are tagged (`v1.0.0`). Pin a commit so an app only moves to a new keyhold on purpose. The MLS library, [ts-mls](https://www.npmjs.com/package/ts-mls), is pinned exactly; it hasn't had a formal audit.
