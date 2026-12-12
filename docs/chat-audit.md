# Chat and storage: audit

Scope: `src/storage`, `src/chat`, and the GitHub provider (since moved to chat-over-github), as of this change. Method: a review of the design and code against the threat model below, then a test for each finding. ts-mls itself was not audited (its own README says it has had no formal audit).

## Threat model

| Actor | Can | Must not be able to |
| --- | --- | --- |
| Storage operator (GitHub, Cloudflare) | read and rewrite everything it stores, see metadata | read messages, names, contacts or attachments; forge or silently rewrite history |
| Stranger | read public directories, send invite notices | read or join any chat |
| Someone with channel access but no ticket (a bug, a stolen GitHub token) | read ciphertext in a space | join the group |
| Malicious member (modified app) | everything an honest member can, plus write any bytes to the space | add, remove or ban others without being an admin; fork honest members; block the group |
| Removed member | keep old keys | read anything sent after the removal |
| Thief of a device | use its keys and GitHub session | stay in or rejoin groups after the owner revokes it |

## Findings fixed in this change

Each has a test (file in brackets).

| # | Severity | Finding | Fix |
| --- | --- | --- | --- |
| 1 | High | Members checked ticket expiry against their own clock, and device revocation against their own directory cache. Two members could reach different verdicts on the same join and split the group. | Commit validity now depends only on the group state and the log. Expiry is enforced by the joiner's app and by channel access. Revocation became a **ban list** in the group policy: an admin or the device's owner bans and removes a revoked device, and every member then rejects it the same way. [robustness: "different clocks"; attacks: "revoked device"] |
| 2 | High | Ticket nonces were only recorded when a join was accepted, but joiners collected them from every entry. A rejected attempt could make later joiners disagree with older members. | One rule everywhere: a nonce is burned the first time it appears in any external commit in the log. [attacks: "replayed after removal"] |
| 3 | High | Address-only tickets (invitee had no identity yet) could be used by anyone able to read the space and claim that address in a self-made certificate. | Members accept only tickets bound to the invitee's root key. Address-only invites are upgraded: the invitee asks, and the issuer's app checks the invitee's directory (which only the address owner can write) before signing a bound ticket. [robustness: "address-only invite"] |
| 4 | High | A device sent at its current epoch without reading the log first, so a member who had just joined couldn't read the message. | `send()` pulls the log first. Found by the GitHub test. [chat: DM on GitHub] |
| 5 | High | Saved group metadata held a sparse array that the canonical JSON writer turned into invalid JSON, so a restarted app couldn't load groups it created. | The writer emits holes as `null` and the metadata no longer has holes. [robustness: "crash safety"] |
| 6 | Medium | One junk entry in the log (not JSON, or a broken link) made every member's sync throw, so any member could block a group. | Junk at a new index is skipped by everyone. A change to history already processed is still fatal (`rewrite_detected`). [robustness: "junk log entry"] |
| 7 | Medium | If the app died after its commit reached the log but before saving the new state, it could never process that epoch again. | The prepared state is kept in box 2 until the append is confirmed. On restart, the app recognises its own entry and adopts that state. [robustness: "crash safety"] |
| 8 | Medium | Channel reconciliation used invites remembered by one device, so the owner's other device could revoke someone whose invite was still pending. | Reconciliation reads tickets from the drop boxes (no per-device state), and re-reads the log before revoking anyone. [robustness: "multi-device space owner"] |
| 9 | Medium | KeyPackage private material in box 2 included a copy of the long-term device signing key. | Only the init and leaf HPKE keys go to box 2. The signing key stays in box 1. |
| 10 | Medium | ts-mls 1.6.4 produces a commit that receivers can't decrypt when a group-context change (policy) and a remove are in the same commit. | Policy changes always travel in their own commit. A modified client that mixes them is rejected by everyone (it can't be decrypted). |
| 11 | Low | Message lengths leaked: MLS padding only pads up to 256 bytes. | Application messages are padded to 256, 512, ... 16 KiB, then multiples of 16 KiB. [robustness: "padded"] |
| 12 | Low | A GitHub folder listing stops at 1,000 files, so the log would stop growing. | The log is sharded, 1,000 entries per folder. [robustness: "sharding"] |
| 13 | Low | Messages for an epoch that never arrives were kept forever. | Capped at 2,000; older ones are reported as undecryptable. |

## Checked and holding

All with tests in `tests/attacks.test.ts` and `tests/chat.test.ts`:

- A non-admin adding, removing or changing the policy is rejected by every member. The group heals with a fresh commit.
- Channel access without a ticket doesn't let anyone join. A forged ticket (signed by a non-admin) and a ticket for someone else are rejected.
- A removed member can't send, and reads nothing new.
- Rewrites by the storage (memory hook, a GitHub force-push of a log file, a rewritten directory) are detected.
- GitHub sees no message text, group name, file name, reaction or contact in any file, description or repo name.
- One-time KeyPackage keys are deleted after use. Old epoch keys are dropped after the retention window.
- The claim-once store hands each item to exactly one of 25 concurrent takers.
- Personal-store ids and contents are opaque. A different K can't open them.
- The full DM flow works in real Chromium (`npm run test:browser`).

## Second audit, library view (2026-11-25)

Keyhold on its own terms, as a library other apps could use, covering PRs #12 to #18. Each fix has a test (file in brackets).

| # | Severity | Finding | Fix |
| --- | --- | --- | --- |
| K1 | Critical | Rejoining after a fork took the GroupInfo of any unprocessable commit entry. Anyone who can write the log (the storage operator, a removed member whose channel access lags) could write an old GroupInfo again: members rejoined an old epoch that still had removed members, who could read them. | A rejoin GroupInfo must be newer than our state, signed by a current member, keep our rules and people (or make only changes the signer may make), and have no banned device. A refused rejoin keeps a pending heal. [rejoin-guard] |
| K2 | Critical | The same path let any member post a GroupInfo with its own rules (itself as sole admin) or without other people; every member, admins included, followed it. | Same checks. [rejoin-guard] |
| K3 | High | Joiners took the GroupInfo of any well-formed entry, including ones members ignore. | Only genesis and commit entries count, and the highest epoch wins. [adversary: look-alike GroupInfo] |
| H1 | High | TOFU pins lived only in the personal store: the operator could delete a contact record (or the index) and swap the directory, and the new key was accepted as first seen. | `PersonalData.open(..., { local })` keeps a device copy of every record and of the index key. [personal-local] |
| M1 | Medium | Personal records could be rolled back or deleted unnoticed (blocks, chat-ended tombstones). | The device copy is merged in and written back (`repairs`). [personal-local] |
| M2 | Medium | `sendFreshMs` can deliver a message to a device removed since the sender's last sync. | Documented trade-off; fast messages are marked and a removed device emits `retracted`. [fast-send] |
| M3 | Medium | Duplicate deliveries (same id) were not part of the documented contract. | Section 7 of chat-storage.md: dedupe by sender and id. |
| L1 | Low | Provider error codes keyhold relies on were undocumented. | Section 7 of chat-storage.md. |
| L2 | Low | One `Chat` per device was assumed, not documented. | Section 7 of chat-storage.md. |
| L3 | Low | Twin cleanup matched sends by leaf index across epochs, though indexes are reused. | Only sends from the same device count. |
| L4 | Low | Over 50 fast sends without a sync lost repost tracking for the oldest. | A send syncs first once 50 are waiting. |

## Known limits (not fixed)

1. **Key forks (audit B6, fixed 2026-11-30).** Every commit's GroupInfo now carries a signed link to the entry it builds on, so the log is a tree of steps anyone can read (`src/chat/branches.ts`). Members judge only steps built on their own (first valid wins; one they can't open is healed, never followed). Anyone who can't judge (a device on another branch, a joiner, a new browser) follows the branch with the newest admin-signed step after the fork; with none, nobody moves and joiners get `unsafe_join`. An admin's app settles such a fork with a key update. Tickets carry the group's step (`head`), and `Chat.join` takes a `checkpoint` from the person's other device. History rewrites stop the group on every device that saw the old history (`history-rewritten`), and `repairHistory` puts it back from the device's own copy. Remaining limits: no protection if an admin is the cheater; a joiner that arrives between a broken step and the first heal can still land on it (it moves once an admin settles the fork, if its device is in the admins' branch); two cheating members together can confuse a device that can't judge until an admin settles it; logs from before parent links have no tree before an admin's first linked step (the "cut"), and joiners use the newest GroupInfo there until then.
2. **Revoked device window.** A stolen device with a working GitHub session can rejoin until an admin's or its owner's app notices the revocation (directories are re-read every hour by default). Revoking the GitHub session is still the user's job.
3. **Space owner leaves.** On GitHub only the repo owner can change access. If the owner leaves or deletes their account, the group keeps working cryptographically, but nobody can let people in or out at the channel level. Organisation-owned repos would fix this.
4. **Address claims of added members.** In an offline add (box 4), the adder checks the KeyPackage against the invitee's directory; other members trust the adder (an admin) on that.
5. **Metadata.** GitHub sees who is in which chat, when they post, how big each item is (in buckets), and every GroupInfo, which lists members' device certificates (root keys and addresses). Repo names are random.
6. **Deleted data stays in git history.** Drop box items and blobs are deleted, but GitHub keeps them. That's safe for Welcomes (their private keys are gone) and tickets (not secret), and attachments are encrypted.
7. **Invite inbox limits.** The inbox is the app's, not keyhold's. Chat over GitHub's Worker caps each inbox (50 entries per sender, 500 in all) and rate-limits posts per user, on top of GitHub's own invitation limits.
8. **Deep imports from ts-mls.** The client uses three internal ts-mls modules (`messageProtection`, `keyPackage`, `ratchetTree`) to learn the sender of a message, which ts-mls doesn't return. The version is pinned exactly (1.6.4).
9. **History backup tradeoff.** On by default. Anyone who gets K can read the backed-up history.

## Release check (2026-12-12, version 1.0.0)

The code is unchanged since the 2026-11-30 audit fixes (B6 key forks, B7 admin-signed GroupInfo for lost-key spaces) and the 2026-12-01 message types (pin, forward). A fresh pass over the crypto entry points found nothing new: envelopes bind version, kind, id, account and parameters as AES-GCM additional data; password envelopes refuse Argon2 settings below the minimum; recovery codes carry a checksum and give a 128-bit secret. 190 tests pass. Two apps use it: [Chat over GitHub](https://github.com/DreamC0der-AI/chat-over-github) and [Agent Chat over GitHub](https://github.com/DreamC0der-AI/Agent-Chat-over-Github).

## Live run against real GitHub

The GitHub provider and its live check moved to [chat-over-github](https://github.com/DreamC0der-AI/chat-over-github) (`docs/github-provider.md`). It passed all 16 steps on 2026-11-05.
