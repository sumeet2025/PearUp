# Nostr identity: accounts, signed messages, profiles and verification badges

Status: **draft, design only.** No feature code in this PR. I want to agree on the plan and the open decisions below first, then build it in small PRs (the checklist at the end).

## What I want

- People can have an account in PearUp that is tied to their Nostr key (their `npub`).
- Messages are signed with that identity, so nobody can forge or alter them, and direct messages are end-to-end encrypted.
- I can open another member's profile and see whether they are really who they say, or someone pretending to be them.
- Someone who has verified their Nostr key gets a badge, something like a checkmark.

I'll be plain about one thing early: a badge can prove "this person controls this Nostr key". It can never prove "this is the real Sumeet from real life". The design tries to make that difference obvious in the UI so nobody is misled.

## 1. Where PearUp is today

I read `lib/identity.mjs`, `lib/identity-store.mjs`, `lib/protocol.mjs`, `lib/room.mjs`, `lib/tree.mjs` and the renderer before writing this.

**What is already protected**
- Every connection between two devices is a Hyperswarm/Noise connection. It is encrypted and authenticated between those two devices (that is the "E2E" we have today), and on top of that both ends prove they know the room secret (`lib/auth.mjs`).
- Each app profile has one long-lived **device key** (Ed25519, `lib/identity.mjs`, stored by `lib/identity-store.mjs`, encrypted with the OS keychain in the Electron app). It signs the handshake of every connection, every record in the invite tree log, bans and room key changes. Blocks and bans are tied to it.
- The tree log is signed, so "who invited whom", removals and reports cannot be faked. Spam reports are sealed to the judges with keys derived from the device keys (`crypto_box_seal`).

**What is missing**
1. **Chat messages are not signed.** A chat message is `{ from, nick, text, ts }` where `from` is a random member id that changes every session (`selfId` in `lib/room.mjs`) and `nick` is whatever the sender typed. Messages are passed on hop by hop through other members (`gossip`). So a member who relays a message could change it, or invent a message "from" someone else, and nobody could prove otherwise. Only the signed roster line (`signPresence`) links a member id to a device key, and chat doesn't use it.
2. **No stable person across devices.** Device key = one install. A person with a laptop and an iPad is two unrelated identities. Reinstalling creates a new one.
3. **Nothing stops display-name spoofing.** Nicknames are free text and not unique. Two members can both be called "Sumeet", and nothing warns you.
4. **No profile.** Only a nickname. No picture, no about text, no way to see how someone joined beyond the invite tree.
5. **Direct, private messages don't exist yet.** If I add them, `sendTo` falls back to flooding when there is no direct connection, so a middle member could read them. Noise only protects each hop, not the whole path.

So the work is mostly **authenticity** (who really said this) and **identity** (who is this person), with a smaller piece about confidentiality of private messages.

## 2. Accounts

A PearUp "account" stays local: there is no server and no sign-up. It is the app profile on this device, which already has a device key and a nickname. "Creating an account" means **linking a Nostr key to that profile**. Nickname-only use keeps working exactly as today.

### Ways to get a Nostr key into PearUp

| Option | How it works | Risk |
|---|---|---|
| **A. Generate a new key in PearUp** | PearUp makes a fresh Nostr key, shows the backup (nsec or 12 words), stores it encrypted with the OS keychain. | Good for people with no Nostr account. If they lose the backup and the device, the identity is gone. |
| **B. Import an existing `nsec`** | Paste the secret key. | The secret that controls their whole Nostr life now sits in one more app. Highest risk if I store it. Mitigation below: use it once to sign the binding, then discard it unless the user asks to keep it. |
| **C. Remote signer (NIP-46, "Nostr Connect" / bunker)** | PearUp shows a `nostrconnect://` QR/link or takes a `bunker://` link. The key stays in the user's signer (for example Amber on Android, nsec.app, or a bunker they run). PearUp only asks it to sign specific events. | The `nsec` never touches PearUp. Needs a relay for the signer conversation and the signer app to be online. |
| **D. Paste only an `npub`** | Shows the npub as a claim. | **Gives no proof at all** and must never earn a badge. Useful only to look up a profile. |

NIP-07 (the `window.nostr` browser extension API) does not apply: PearUp is an Electron app with no browser extensions. NIP-55 (Android signer intents) only helps if there is an Android app later.

### What I recommend as the default

- The screen offers **C first** ("Use my Nostr signer"), then **A** ("Create a new Nostr key"), then B tucked under "Advanced".
- The important trick that makes this cheap: **the Nostr key is used rarely.** Day to day, messages are signed by the device key (section 4). The Nostr key signs only a small binding statement when a device is linked, and the profile (kind 0) when it changes. So with C the user taps "approve" in their signer once per device, and with B PearUp can sign the binding and then **forget the nsec** by default.
- Build order (see checklist): A and B first, because they work offline with no relays and are easiest to test. C comes right after.

### Key storage on the device

- The Nostr secret, if it is kept at all, lives in the Electron **main** process only, encrypted with the OS keychain through the same `safeStorage` codec already used for the device key (`electron/safe-storage-codec.js`). It is **never sent to the Bare worker**, same as the device key file today. The worker only ever receives finished, signed events.
- Export for backup uses NIP-49 (`ncryptsec`, password-encrypted) or the nsec shown once on screen.
- The npub, a label and "last used" are plain data and fine to keep in saved rooms.

## 3. Binding a device key to an npub

Goal: other members can check that **this device key is authorised by this npub**, and that the device agrees.

**The binding** is two signatures, made once per device:

1. **Nostr event** signed by the npub (BIP-340 Schnorr, standard Nostr). Kind `30078` (NIP-78 "application-specific data", replaceable by a `d` tag):
   - `d` tag: `pearup:device:<device public key hex>`
   - content: `{ "v": 1, "app": "pearup", "ipk": "<device key>", "label": "MacBook", "exp": <unix time> }`
   - optional NIP-40 `expiration` tag.
2. **Device counter-signature**: the device key signs `"pearup/v4/bind" | event id`. This proves the device accepted it, so nobody can attach somebody else's device key to their npub.

Both are checked by everyone with no network: Schnorr check for the event, Ed25519 check for the device.

**Multiple devices.** Each device gets its own binding event (a different `d` tag). The profile shows "3 devices". In the invite tree, members are still device keys, so a small lookup maps device key to npub to merge them in the UI.

**Revocation.** The npub publishes a newer event with the same `d` tag and `{ "revoked": true }`. Members keep the newest event per (npub, device) and drop the old one. It is passed around inside rooms like everything else, and optionally published to relays. Bindings also expire (say after a year) and are renewed automatically, which limits the damage of a revocation that nobody saw. A device that is lost with no access to the Nostr key can't be revoked by itself. That is the honest trade-off of a key you can't rotate.

**Nostr has no key rotation yet.** If the nsec leaks, the person has to start over with a new npub. With a remote signer or an offline backup this is less likely, which is another reason for the default in section 2.

## 4. Signing messages

**Sign chat and actions with the device key, bound to the npub.** Not with the Nostr key.

- A chat message becomes `{ from, nick, text, ts, uid, ipk, sig }`, where `sig = Ed25519(device key, "pearup/v4/chat" | room | uid | ts | text)`. About 100 extra bytes. Signing costs microseconds and needs no prompts and no network.
- A receiver checks the signature, then looks up `ipk` in the binding table (section 3) to get the npub. A relaying member can no longer change the text or invent messages. If it doesn't check out, the message is dropped or shown as "can't verify".
- Old clients (0.4.0 and earlier) drop unknown fields in `validateEnvelope`, so they simply show unsigned messages. New clients mark unsigned messages with a small "unsigned" note, so mixed rooms still work.
- The tree log records and the sealed reports are already signed by device keys. Nothing changes there.
- **Why not sign every message with the Nostr key?** It would need the nsec or a signer round trip for every message, and Schnorr/secp256k1 is slower than Ed25519 in the Bare/mobile target. The binding already gives the same guarantee: the npub authorised this device.

**Group rooms too (yes).** This is the same for group chats. Every room message, from any member, is signed by the sender's device key, which is bound to their npub. Every member checks the signature when the message arrives, whether it came directly from the sender or was passed on by another member. So a relaying member can't change a message or write one in someone else's name, and no server is involved. Chat room messages are readable by all members of the room (each connection is encrypted, and everyone in the room is meant to read the chat), so for group rooms the gain is authenticity. For **private messages** on top of that, the content is also sealed so only the recipient's devices can open it (below).

**One honest cost:** signed messages can be proven to a third party ("he really said this"). Today's chat has no signatures and is deniable. I think authenticity matters more for a room app, and the tree log is already non-deniable, but it is a real change, so it is in the decisions below.

### Where extra end-to-end encryption actually helps

- **Group chat in a room:** everyone in the room already holds the room key and can read everything. Nostr keys do not change that. The new value is authenticity, not secrecy.
- **Private messages (not in the room feed):** here there is real value. A DM that is passed on through other members, or stored and delivered later, should be sealed so only the recipient can read it.
  - **Recommended for v1:** seal to the recipient's **device keys** with `crypto_box_seal` (via the Ed25519 to X25519 conversion we already use for sealed reports). One copy per bound device of the recipient. No new crypto, works in Bare, no nsec needed.
  - **NIP-44** (secp256k1 ECDH + ChaCha20 + HMAC, with NIP-17 style wrapping) is the right tool only if I later want DMs that other Nostr apps can read, or delivery through Nostr relays when the other person is offline. That needs the Nostr key (or signer) for every message, so it is a later, optional step.
  - Neither of these gives forward secrecy on its own (a stolen device key can open old stored DMs). Noise gives forward secrecy only for the live connection. I would say that plainly in the UI rather than promise more.

## 5. Profiles

A profile view opens from a member in the room, the tree, or a chat message. It shows:

- Display name and picture (see below), about text
- Short npub (for example `npub19dfd7w…uskuccks` as a visible fingerprint, with copy) and a small colour/emoji fingerprint made from the key
- NIP-05 name if there is one, and whether it checked out
- Joined via: who invited them (from the tree, only as far as the viewer's branch rules allow)
- Their devices (count, labels), online or not
- Badge and why ("Nostr verified", NIP-05 address, "verified by you in person"), see section 6
- Buttons: Verify in person, Block, Report

**Where the data comes from, in this order:**
1. **Peer to peer in the room (works with no internet).** Members share their own Nostr **kind 0** profile event, signed by the npub, in a new `id/profile` message. Everyone checks the signature and keeps the newest `created_at`. Capped to about 4 KB, text only, fields sanitised the same way as nicknames.
2. **Cached on this device** from earlier rooms.
3. **Nostr relays, optional.** If the user turns on "look up profiles online", PearUp can fetch a kind 0 for an npub it already knows. This is off by default, because contacting relays tells them your IP and which npubs you are interested in. The relay list is editable. Offline-only mode is fully supported.

**Pictures.** No automatic fetching of picture URLs from other people's profiles (that leaks your IP to whoever hosts the image, and is a tracking trick). In the first version a profile shows initials / a generated avatar, plus the URL as text. Real pictures come later through the small-file transfer planned in the UI redesign (#8, step 6), sent peer to peer and size-limited.

### 5.1 Extra profile info for accounts with a verified Nostr key

When a member has a linked Nostr key and someone opens their profile card, the card also shows basic facts about that Nostr account: how old it is, which relays it uses, whether it is a bot, how many people muted or blocked it, and a link to open it in a Nostr app. Almost all of this lives on Nostr relays, so the card has to say where each fact came from and how far it can be trusted.

**Mock-up of the extra part of the card (made-up data):**

```
┌──────────────────────────────────────────┐
│ Ada Lovelace                   ★N        │
│ npub1q…7xyz   🟣🟠🟢 (fingerprint)        │
│                                          │
│ Seen on Nostr since  about Mar 2021  (i) │
│ Relays       relay.damus.io (+4)         │
│ Bot          not marked as a bot         │
│ Followed by  about 1,200  · 3 you follow │
│ Muted by     at least 4 (public lists)(i)│
│ Reported     1 public report             │
│                                          │
│ [Open in Nostr app]   [Open on the web]  │
└──────────────────────────────────────────┘
```

| Info | Where it comes from | Honest label |
|---|---|---|
| **Account age** | A date the account itself wrote is useless: `created_at` is chosen by the author and can be set to any past date, even to 0. So I use the **oldest signed event by that npub that several independent relays hold** (for example the profile itself, the relay list, the follow list). The event can't be altered without breaking its signature, but it can be backdated. Events dated in the future are ignored. If the account has an **OpenTimestamps** proof (NIP-03, kind 1040) that checks out against Bitcoin, that is a real "existed before this date" proof. But NIP-03 is marked "unrecommended" in the NIP list (needs an update against one attack), so I only show it as extra, and only after checking the proof. | "Seen on Nostr since about Mar 2021", with (i): "Based on the oldest signed event found on the relays I checked. A relay may have deleted older events, and the author could have set an older date. It's a rough idea of how old the account looks, not a proof." |
| **Relays** | **NIP-65** relay list (kind 10002): the relays the account reads from and writes to, with `read`/`write` marks. If there is no kind 10002, fall back to relays listed in old kind 3 lists, and say it is old-style. | "Relays (from their relay list)" |
| **Bot** | **NIP-24** kind 0 `bot` field, which the account sets about itself. | "Says it's a bot" when true, "not marked as a bot" otherwise. Never "not a bot": a bot can simply leave the field out. Automatic bot detection is out of scope. |
| **Muted / blocked** | Count the **kind 10000 mute lists** (NIP-51) whose `p` tags contain this pubkey. Only **public** mutes are visible. Since NIP-51 lets people encrypt private list items, and many clients put everything private by default, the real number can be much higher. Each relay only holds part of the network. For merging several relays without counting the same list twice, NIP-45 `COUNT` with the HyperLogLog value is the clean way. `nostr-tools` has `pool.countMany` for followers and can count with HLL. Without HLL, download the events and remove duplicates by id/pubkey. | "Muted by at least N (public lists)", with (i) explaining private mutes and partial relay coverage |
| **Followed by** | Count kind 3 follow lists that tag this pubkey, same way as mutes. More useful than mutes. | "Followed by about N" |
| **Followed by people you follow** | Web of trust from my own Nostr follow list (kind 3) and the target's followers. Needs my own npub linked. | "3 people you follow follow this account" |
| **Reports** | Optional: count **NIP-56** reports (kind 1984) with a `p` tag for this pubkey. Anyone can file one and it is easy to spam, so it is a weak signal. | "N public reports" |
| **Open in Nostr app** | **NIP-21** link `nostr:<npub>` opened by the operating system with the default Nostr app (on desktop: the registered handler). Fallback when no app handles it: web link `https://njump.me/<npub>`. | Buttons "Open in Nostr app" and "Open on the web" |

**When lookups happen, and privacy**
- Lookups run **only when the user opens a profile card**, never in the background, and only if online lookups are allowed (decision 3). Results are cached on this device for about a day, with a "last checked" time and a Refresh button.
- Relays and any indexer see my IP address and which npub I looked up. One card can mean several requests (profile, relay list, oldest event, mute/follower counts). The privacy note on the card says this.
- **Offline, or online lookups off:** the card shows only what was shared peer to peer in the room (name, about, badges, joined via, devices) plus what is already cached, and says "No online info" for the rest.
- To ask relays about an account, I first need to know where it writes. The account's own NIP-65 list can be found on relay-list indexers (for example the Coracle indexer, which says it stores relay list events), or I ask a few big public relays. The default is a few big public relays (decision 7).
- **What I found about indexers:** the nostr.band stats API (`api.nostr.band/v0/stats/profile/<pubkey>`) used to return follower and zap counts, but it did not answer from my machine today (TLS connection failed), so I won't rely on it. Some relay software (nostrfy) has a REST endpoint with `first_seen`, but that is per-relay software, not a public service I can count on. No indexer I found gives mute counts or account age as a clean, trusted number. So the default is to ask normal relays, and a third-party indexer is optional.

**Source setting (decided 10 Dec 2026).** Normal relays are used by default, and a setting lets users choose a third-party stats service instead.
- **Settings → Profile card data source:** "Normal relays (default)" or "Third-party stats service". It is off by default (normal relays).
- With the third-party option, the user picks from a short list of known services or types their own URL (for example a nostr.band-style stats API, or a self-hosted service). The list only holds services that answered a check when the step is built, because I don't want to ship a dead default.
- **Privacy note next to the setting:** "This service sees your IP address and which profiles you look up."
- **Source label on the card:** every figure says where it came from, for example "Followed by about 1,200 · from relays" or "· from <service>". Figures from a third-party service are not signed or checkable by PearUp, so the label makes that visible.
- If the chosen service doesn't answer or doesn't have a figure, the card falls back to relays, and says so. If relays also have nothing, it shows "No online info".
- The service is only contacted when a profile card is opened and online lookups are on, same as relays.

## 6. Verification and badges

**Decided (10 Dec 2026):** the badge is a **small purple star with an "N" inside**, shown next to the name, meaning **"Nostr verified"**. It appears when the npub has cryptographically signed the device binding (section 3). It replaces the key icon from the earlier draft.

![Nostr verified badge: purple star with N](nostr-badge.svg) ![Nostr verified, plus verified in person](nostr-badge-in-person.svg)

Left: Nostr verified. Right: Nostr verified, plus the small check for "verified by you in person". Sketch files: [`nostr-badge.svg`](nostr-badge.svg), [`nostr-badge-in-person.svg`](nostr-badge-in-person.svg). At a very small size (about 16 px) the N is hard to read, so I'd draw the inline version at 16 to 20 px with a bolder N and check it on a real screen.

| State | Shown as | What it proves | What it doesn't |
|---|---|---|---|
| No Nostr key | name only, no icon | nothing, same as today | |
| **Nostr verified** | small purple star with N | The device is authorised by that npub, and this is the same key as last time. | Anyone can make a key, so it says nothing about who the person is in real life. |
| Domain verified (NIP-05) | the NIP-05 address as text next to the name, for example `ada@example.com` | The npub is listed on that domain's `/.well-known/nostr.json`, and the name matches. Needs one HTTPS fetch, cached. | The person controls that domain's name entry, not that they are a given real-world person. |
| **Verified by you in person** | a small extra mark on the badge: a tiny green check in a white circle at the bottom right of the star | You compared safety numbers or scanned their QR in person, or confirmed on a call. Stored only on your device. | Applies only for you. Others don't see it. |
| (later) Vouched | "Vouched by 3 members you trust" | Members you verified signed "I vouch for this npub" messages in the room. | Trust is only as good as those members. |

**Tooltip on the badge:** "Nostr verified: this person controls this Nostr key. It doesn't prove who they are in real life."

**Impersonation defences**
- **Same-name warning.** If two members in a room show the same display name with different keys, both get a warning and a different colour. A member whose name matches someone you verified, but with a different key, gets a red "not the person you verified".
- **Name or key change alerts.** If a known npub changes its display name, or a known device key shows up under a different npub, say so in the room.
- **Always show the fingerprint.** The short npub and a colour/emoji fingerprint sit next to the name in the profile, so a lookalike is visible.
- **Safety number and QR.** The same idea as Signal: derive a number from both npubs (sorted, hashed, shown as 12 groups of 5 digits and as a QR). Two people compare in person or on a call, or scan each other. A match sets "verified by you" (level 3).
- **Honesty line in the UI.** Next to every badge, one tap shows exactly what it does and doesn't prove: it proves control of a key, not a real-world identity.

## 7. How this fits the invite tree, reports and points

- **Invite tree.** Tree members stay identified by device key, so nothing in the signed log breaks. Bindings come as separate signed messages first. When the points system needs them, a compact `bind` record (npub, event id) can be added to the tree log so everyone computes the same thing from the same log.
- **Second device without a new invite.** The tree already has an `adopt` record kind. A second device with a valid binding to an npub that is already in the room, approved by an existing device of that npub, could be adopted without using a new invite. Details in its own step.
- **Reports and bans.** Today a ban is against a device key, so a new install escapes it. If a banned device was bound to an npub, members can refuse any new device bound to the **same npub**. But an npub is free to create, so this only stops the lazy case. I don't want to oversell it as ban-evasion protection. The invite tree (a new person still needs an inviter who is accountable for them) stays the real defence.
- **Points system (not built yet).** Scores should belong to the person, so reinstalling or adding a device doesn't reset or split them: score follows the npub when a binding exists, otherwise the device key. To keep a fresh key from being a free reset, a new unbound key starts at the same 100 but with the lowest trust (cannot judge reports) until it has some history. That needs a decision when the points PR is built, so this PR only reserves the idea.
- **Spam reports stay sealed.** Reporter identity must still be hidden. Profiles and badges must never reveal who reported whom. Sealed reports keep using device keys; the badge system never touches them.
- **Privacy of the npub itself.** A Nostr key is public and can be linked across rooms and to the person's Nostr posts. So showing the npub in a room is **opt-in per room**, with a clear note: "Everyone in this room can see this key and can link it to your Nostr profile."

## 8. Libraries and Bare / iPad

- **`nostr-tools`** (MIT) covers what is needed: `pure` (keys, event signing and checking), `nip19` (npub/nsec), `nip05`, `nip44`, `nip46`, `nip49`. It is built on `@noble/curves`, `@noble/hashes` and `@scure/base`, which are small pure-JS libraries with no native code. PearUp already depends on `@scure/bip39`, which is from the same family, so this adds little new.
- **To verify in a spike before committing to it:**
  - noble needs a random source. Browsers and Electron have `crypto.getRandomValues`. Bare may not, so wire it to `sodium.randombytes_buf` explicitly (or keep all signing in Electron main and only verification in the worker).
  - Relay/WebSocket access from Bare. `nostr-tools` uses WebSocket. In Electron this can live in the main process. For iPad on Bare, I need to check a WebSocket module exists. If it doesn't, relay features are skipped there: all the core features (binding, signing, P2P profiles, safety numbers) work without relays.
  - Verification is pure CPU and only needs `schnorr.verify` and `ed25519.verify`, so it is easy to run everywhere.
- Device-key signing and sealing keep using `sodium-universal`, as now.
- No new native modules, and no server of any kind.

## 9. Wire changes (so nothing surprising later)

- New channel `id` in `lib/protocol.mjs` with whitelisted types: `bind` (Nostr event + device counter-signature), `profile` (kind 0 event), `revoke`, and later `vouch`. All go through `validateEnvelope` with strict field checks and size caps, like everything else.
- `chat/msg` gets optional `ipk` and `sig` fields.
- Saved rooms keep a small table of seen bindings and cached profiles. Nothing secret goes in there.
- Old clients ignore the new fields and message types.

## 10. Threats I'm designing against

| Threat | Defence |
|---|---|
| A relaying member edits or forges a chat message | device-key signature per message (step 1) |
| Someone copies my name | same-name warning, fingerprint, safety number |
| Someone claims my npub without having it | binding needs a Schnorr signature from that npub |
| Someone attaches my device key to their npub | binding needs the device's counter-signature |
| Replayed old binding after revocation | newest event per (npub, device) wins, plus expiry |
| Leaked device key | revoke from the npub, short expiry |
| Leaked nsec | not recoverable (Nostr limit); reduced by signer/discard-after-use default |
| A profile picture URL tracks viewers | no automatic fetching |
| Relay lookups reveal who I'm curious about | off by default, offline mode works fully |
| Badge read as "real person verified" | levels, explanations, and honest wording |

## 11. Decisions

All seven decisions are decided (10 Dec 2026).

1. **Default way to link a key.** *Decided 10 Dec 2026:* build generate/import first (simple, offline), then the remote signer (NIP-46), and show the signer first in the UI. Import is used once to sign the binding and is forgotten afterwards unless I choose to keep it.
2. **Is showing my npub in a room opt-in?** *Decided 10 Dec 2026:* yes, opt-in per room. Nickname-only stays fully supported. Later the owner can optionally require a linked key to join.
3. **Relays and online lookups.** *Decided 10 Dec 2026:* off by default. One setting turns on profile and NIP-05 lookups, with 2 or 3 default relays I can edit. Everything core works with no internet.
4. **What the badge means.** *Decided 10 Dec 2026:* a small purple star with an "N" inside next to the name, meaning "Nostr verified" (the npub signed the device binding). It replaces the key icon. A verified NIP-05 address is shown as text next to the name. In-person verification (safety number / QR) adds a small extra mark, a tiny check on the badge. Tooltip: "Nostr verified: this person controls this Nostr key. It doesn't prove who they are in real life."
5. **Message signing and DM encryption.** *Decided 10 Dec 2026:* sign all chat with the device key (not the Nostr key), and seal DMs to the recipient's device keys. NIP-44 only if I later want relay-delivered DMs. **This includes group rooms:** every room message is signed by the sender's device key and checked by every member, so relaying members can't alter or forge it. Room messages are readable by all room members (each connection is encrypted). Private messages are additionally sealed to the recipient. Signed messages are no longer deniable, which I accept.
6. **Points and bans follow the npub?** *Decided 10 Dec 2026:* yes for score and bans when a binding exists, but with a "new key has low trust" rule so a fresh key is not a free reset. The exact rule is set when I build the points PR.
7. **Where do the Nostr account facts on the profile card come from?** *Decided 10 Dec 2026:* use normal relays by default, and add a setting so users can optionally choose a third-party stats service (a short list of known services or their own URL). The setting is off by default, has a privacy note that the service sees which profiles you look up, and each figure on the card says where it came from.

## 12. Checklist (small PRs, each shippable alone)

Nothing below is built yet. I'll tick these as I go. All decisions are settled.

- [ ] **0. Spike: libraries on Bare and Electron.** Confirm `nostr-tools` (or noble directly) loads and signs/verifies in the Bare worker and Electron main, check the random source, and check relay WebSocket options. Notes only, no UI.
- [ ] **1. Sign chat messages with the device key.** `ipk` and `sig` on chat messages, check on receive, an "unsigned" note for old clients, tests for a forged and an edited message through a relaying member. Valuable on its own with no Nostr at all.
- [ ] **2. Member profile card (no Nostr yet).** Name, short device fingerprint, how they joined, online, devices, plus the same-name warning.
- [ ] **3. Nostr key module.** Generate, import (nsec/NIP-49), npub display, backup screen. Secret only in Electron main with the keychain codec, never in the worker. Unit tests with fixed vectors.
- [ ] **4. Binding.** Create, verify, expire and revoke the two-signature binding, `id/bind` messages, a per-room "show my Nostr identity" switch, purple star with N badge. Tests for forged, replayed, revoked and expired bindings.
- [ ] **5. Profiles over the room.** Share and verify kind 0 profiles peer to peer, size caps, sanitising, shown in the profile card.
- [ ] **6. NIP-05 and optional relay lookups.** Settings toggle (off by default), cached results, NIP-05 address shown as text next to the name.
- [ ] **6b. Nostr account info on the profile card.** For members with a linked key, when someone opens their card: "seen on Nostr since about <month year>", relays (NIP-65), bot flag (NIP-24, labelled "says it's a bot"), "muted by at least N" (public kind 10000), "followed by about N" (kind 3), "followed by people you follow", optional public reports (NIP-56), and "Open in Nostr app" (`nostr:<npub>`, NIP-21) with a web fallback (njump.me). Only looked up when the card is opened and online lookups are on, cached about a day, privacy note. Offline shows only peer-to-peer data. Tooltip on each number explains what it means.
- [ ] **6c. Optional third-party stats service.** Settings choice "Normal relays (default)" or "Third-party stats service", with a short list of known services and a custom URL. Off by default. Privacy note next to the setting, a source label on each figure ("from relays" / "from <service>"), and a fallback to relays when the service doesn't answer. Only after 6b.
- [ ] **7. Verify in person.** Safety number and QR, "verified by you" stored locally, small check mark on the badge for "verified by you in person", red warning for a lookalike of someone verified.
- [ ] **8. Remote signer (NIP-46).** `bunker://` and `nostrconnect://` link or QR, approve a binding without PearUp ever holding the nsec.
- [ ] **9. Sealed direct messages.** Seal to the recipient's bound device keys, a DM view, honest wording about forward secrecy.
- [ ] **10. Add a second device.** Use the existing `adopt` record so a device bound to an npub already in the room joins without a new invite.
- [ ] **11. Vouches.** Signed "I vouch for this npub" messages and a count shown to people who trust the voucher.
- [ ] **12. Tree, bans and points integration.** `bind` record in the tree log, scores and bans follow the npub, after the points system PR lands.

Each step gets tests and a README/CHANGELOG note, and I'll test screens on two machines before asking for review. Nothing here changes `main` until I say so.
