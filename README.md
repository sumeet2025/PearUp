# 🍐 PearUp (PearTalk)

A Keet-like **P2P room** app: chat, optional audio/video calls, and a **Games** tab. No accounts and no central game server — a private invite (6 words or a QR code) is all you share.

Built on **Holepunch Pear Runtime, Hyperswarm and Bare**, with an Electron desktop shell. The long-term plan is the same P2P core on Mac, Windows, Linux, and later iPad via Bare.

This is the `p2p-chess` branch. Rooms and two-player chess work; see [Status](#status) for what is proven and what is still ahead.

```
┌──────────────────────────── your machine ───────────────────────────┐
│  Electron renderer (UI)  ──NDJSON──▶  Electron main  ──pear.run──▶  │
│  window.app bridge        ipcMain      (pear-runtime)   Bare worker │
│                                                            │        │
└────────────────────────────────────────────────────────────┼────────┘
                                                              │ Noise-encrypted
                        ┌─────────────────────────────────────┘  Hyperswarm streams
                        ▼                                        (sys · chat · call · game
              other peers in the same room topic                multiplexed on each socket)
```


## About

PearUp is a Keet-like P2P room app: chat, optional audio/video calls, and a Games tab (chess first). No accounts and no central game server — a private invite (6 words or a QR code) is all you share.

- **Author:** [Sumeet](https://github.com/sumeet2025) ([github.com/sumeet2025](https://github.com/sumeet2025))
- **Repository:** [github.com/sumeet2025/PearUp](https://github.com/sumeet2025/PearUp)
- **License:** [Apache-2.0](LICENSE)
- **Nostr:** `npub19dfd7w8zxfdfywqmqxpt92wq6tx4p0mvfqv6yuyg0cv9d7duj4uskuccks`
- **Primal profile:** [primal.net/s](https://primal.net/s)
- **Lightning:** `s@primal.net`

The in-app **About** dialog (button on the join screen and in the main header, and the native About menu) shows these details, two scannable QR codes (Primal profile and Lightning zap, same content as [TVFrame](https://github.com/sumeet2025/tvframe)), and live version numbers.

## Versions

This branch is **0.3.1**. See [CHANGELOG.md](CHANGELOG.md).

Installed versions from `package-lock.json`:

| Package | Version |
|---|---|
| PearUp | 0.3.1 |
| electron | 37.10.3 |
| pear-runtime | 1.4.0 |
| bare-sidecar (embeds Bare 1.39.0) | 0.5.18 |
| hyperswarm | 4.17.2 |
| hyperdht | 6.37.0 |
| hypercore-crypto | 3.7.0 |
| chess.js | 1.4.0 |
| b4a | 1.9.0 |
| qrcode | 1.5.4 |
| @scure/bip39 (invite word list) | 2.4.0 |
| sodium-universal (Argon2id, keyed hash) | 5.0.1 |
| jsqr (vendored in `renderer/vendor`, Apache-2.0) | 1.4.0 |

The About dialog also reports Electron, Chromium, Node and Bare versions from the running process.

## Status

### What works today

Automated tests and two Electron windows on a Linux local testnet; Sumeet also ran it on one Windows PC (`npm start` + `npm run start:2`) and on **two Windows PCs** — same WiFi, and over the internet (phone hotspot + US VPN). See [Manual test log (2 Dec 2026)](#manual-test-log-2-dec-2026).

- [x] Create / join a room with a private invite: 6 random BIP39 words (or 12 for high security), also as a `pearup://` link and a QR code (no crash)
- [x] Room security: every connection must prove the room secret, every message is validated, size-capped and rate-limited, and you can block a device — see [Security](#security)
- [x] Room names, a member limit, and several saved rooms open at once with unread counts — see [Rooms](#rooms)
- [x] Two peers discover each other and exchange chat
- [x] Two-player chess in the Games tab (challenge, accept, resign, rematch)
- [x] Both peers independently validate every chess move (chess.js); illegal and out-of-turn moves are rejected
- [x] Audio/video calls between two machines (WebRTC; signaling over the swarm), including during a chess match. Same-machine video can fail if one camera can't be shared — use audio, or two machines
- [x] **Real-internet test** — two Windows PCs on separate networks (one on a phone hotspot with a US VPN) connected P2P with no server; chat and video call worked
- [x] Blitz Quiz (host-authoritative; kept from the original app)
- [x] macOS, Linux, and Windows desktop (same Electron codebase). Holepunch/Hyperswarm/Bare run on all three, so a Windows player can join the same room as a Mac player
- [x] `npm test` (63 tests) and an offline local-DHT flow (`npm run testnet`)

### What's on the way next

- [ ] **Reliable delivery and fast reconnect** — ack and resend for chat and moves, and reconnect within seconds when the network changes. Today there is no queue: a mid-session VPN disconnect lost one chat message, and the connection took about 2 minutes to heal on its own
- [ ] **Signed moves and persistent keys** — today a chess message names its sender with a self-chosen, per-launch id (accepted only over the direct connection to that peer). Signing with a lasting keypair is next, and cards/poker will need it too
- [ ] **Resume a game** after a restart or disconnect
- [ ] **Rejoin reliability** — after a hard quit, rejoining the *same* room code has once failed to connect within ~20 s, while a new code connected immediately (likely a stale DHT announce)
- [ ] **Bundle Tailwind locally** so the UI doesn't depend on the CDN

### Roadmap later

- [ ] **iPad via Bare** (pear-mobile / a Bare iOS app). The desktop Electron shell will not run on iPad
- [ ] **Card games** on the same room and message envelope
- [ ] **Poker** with no trusted dealer: [mental poker](https://en.wikipedia.org/wiki/Mental_poker), or a threshold dealer committee (for example a random 3 of 10 devices drawn from other players hold the deck keys per hand, with rotation and a stake against fake devices)
- [ ] **Cashu / Lightning** for chips
- [ ] Persistent chat and identity (Corestore at `pear.storage`)
- [ ] Packaged desktop builds (Electron Forge or Pear stage/provision)


## Manual test log (2 Dec 2026)

All of these were run by Sumeet on Windows PCs, on the `p2p-chess` branch.

- **Two Windows PCs on the same WiFi.** Room join, chat, and chess all worked.
- **Video and audio call** between those two PCs worked well, and a **chess match ran during the call**.
- One terminal printed `stun_port.cc … Binding request timed out`. That is a harmless Chromium WebRTC STUN probe on one network interface. Chat and chess go over Hyperswarm, not STUN, so they are unaffected. A same-WiFi call can still connect directly.
- **One PC on a US VPN, still on the same WiFi.** The session and video call worked. This may have connected over the LAN and skipped the VPN, so it is not a conclusive internet test.
- **VPN switched off mid-session.** One chat message was lost. After about 2 minutes the connection healed by itself, and later messages arrived. Cause: no ack/resend queue, and slow detection of a dead connection after a network change. Fix is on the [What's on the way next](#whats-on-the-way-next) list (reliable delivery + fast reconnect).
- **Separate networks** — one PC on a phone hotspot with a US VPN. The two connected P2P with no server; chat and video call worked. Video quality was a bit low at about 21 Mbps, which is expected on a hotspot plus a VPN hop.

## Prerequisites

- [Node.js LTS](https://nodejs.org/) (18+, 20+ recommended) and npm
- [Git](https://git-scm.com/) ([Git for Windows](https://git-scm.com/download/win) on Windows)

`npm install` downloads Electron (~100 MB) and native prebuilds — the first install takes a minute.

## Run it

The app is on the **`p2p-chess`** branch (not `main`).

### macOS or Linux (Terminal)

```bash
git clone https://github.com/sumeet2025/PearUp.git
cd PearUp
git checkout p2p-chess
npm install
npm start
```

### Windows (PowerShell)

```powershell
git clone https://github.com/sumeet2025/PearUp.git
cd PearUp
git checkout p2p-chess
npm install
npm start
```

If Windows Firewall asks about Electron or Node, **allow it on private networks** or peers will not connect.

### Two players on one computer

Each window needs its own storage (its own identity). In a second terminal / PowerShell window, from the same `PearUp` folder:

```bash
npm run start:2
```

(`npm run start:3` / `start:4` for more instances.)

1. In window A, pick a nickname and a room name, click **Create room**. The room's **Invite** button shows the 6 words and a QR code.
2. In window B, pick a nickname, paste the **same words** (or the `pearup://` link, or use **Scan QR**), click **Join room**. Within a few seconds both sidebars should list two participants.
3. Chat both ways, then play chess (below).

On some systems (notably Windows) two local windows can't share one webcam. Use **Audio call** for a same-machine call test, or run the two instances on two machines for video.

### Two machines

Install as above on each computer and share the invite (the words or the QR code). Machines need internet access (Hyperswarm DHT + UDP hole punching). On the same LAN, discovery is usually almost instant. This has been tested on two Windows PCs on the same WiFi and on separate networks (phone hotspot + US VPN); see the [manual test log](#manual-test-log-2-dec-2026). Some strict routers or corporate firewalls can still block hole punching, and there is no relay fallback yet.

### Offline / no public DHT (local testnet)

Useful when you are offline, or to isolate tests from the public DHT:

```bash
npm run testnet                                   # terminal 1 — prints 127.0.0.1:49736
npm start -- --bootstrap 127.0.0.1:49736          # terminal 2
npm run start:2 -- --bootstrap 127.0.0.1:49736    # terminal 3
```

On Windows PowerShell the same commands work. Leave `npm run testnet` running while the app windows are open.

### Automated tests

```bash
npm test
```

Covers topic derivation, two Hyperswarm peers discovering each other and chatting on a local HyperDHT testnet, room isolation, chess rules (illegal / out-of-turn / wrong ply / desync / promotion / mate / resign), a full chess game over the swarm including rejected bogus moves, and an end-to-end run through two real Bare workers.

## How to play chess

Both peers run the same rules library and check **every** move. There is no host; a bad or out-of-turn move is rejected, and a legal move that produces a different position flags a desync (start a rematch).

1. Both join the same room.
2. Open **Games → Chess**, or click **♟️ Play chess** in the sidebar.
3. Pick the opponent, click **Challenge**. The other side clicks **Accept** (or **Decline**).
4. Click a piece to see legal moves, then click a target square. Choose the promotion piece in the dropdown *before* promoting a pawn.
5. **Resign** ends the game. **Rematch** starts a new one with colors swapped.

## Architecture

```
PearUp/
├── package.json          # scripts + deps (pear-runtime, hyperswarm, chess.js, …)
├── electron/
│   ├── main.js           # PearRuntime boot, BrowserWindow, worker spawn, IPC bridge
│   └── preload.js        # window.app.send / onEvent
├── renderer/             # UI: join, chat, calls, Games tab (chess + quiz)
├── workers/main.mjs      # thin Bare.IPC shell around lib/room.mjs
├── lib/
│   ├── invite.mjs        # BIP39 invites, Argon2id key derivation, pearup:// links
│   ├── auth.mjs          # room-secret proof bound to each connection
│   ├── protocol.mjs      # schema validation + size limits for every wire message
│   ├── room.mjs          # one room: swarm, auth, gossip, chat, signaling, games, block list
│   ├── room-manager.mjs  # several rooms at once, one swarm each
│   ├── saved-rooms.mjs   # the local list of rooms (name, invite, last used)
│   ├── topic.mjs         # short code → topic (only when explicitly allowed)
│   └── chess-session.mjs # per-peer chess rules (chess.js)
├── scripts/testnet.mjs   # local HyperDHT for offline / same-machine testing
└── test/                 # node --test
```

- **Layers.** The renderer never talks to the network. It sends commands through `window.app`. Electron main boots `pear-runtime`, spawns the Bare worker, and shuttles newline-delimited JSON. All networking lives in `lib/room.mjs` (so Node tests can run the same code).
- **Invite → topic and secret** (`lib/invite.mjs`): the invite words are stretched with Argon2id, then `topic = hash('pearup/v3/topic' | seed)` and `secret = hash('pearup/v3/secret' | seed)`. See [Security](#security). Short codes (only if you explicitly allow them) use `hypercore-crypto.hash('pearup:room:' + code)` as before.
- **One swarm, multiplexed channels.** Chat, call signaling, quiz, and chess all ride the same Noise-encrypted streams as JSON envelopes `{ ch: 'sys'|'chat'|'call'|'game', … }`.
- **Chess has no host.** Quiz is still host-authoritative (the peer who starts it validates answers). Chess does the opposite: every device validates every move.

### Wire protocol

One JSON object per line on each stream:

| channel | type | direction | purpose |
|---|---|---|---|
| `auth` | `proof` | direct | first message on every connection: proves the room secret (see [Security](#security)). Nothing else is accepted before it verifies |
| `sys` | `hello` | direct | identify on a new connection; carries the room name and member limit |
| `sys` | `full` | direct | a member turned you away: the room is at its limit |
| `sys` | `roster` | gossip | presence + call participation |
| `sys` | `leaving` | gossip | instant departure |
| `chat` | `msg` | gossip | room chat |
| `call` | `signal` | targeted | WebRTC offer / answer / ICE |
| `game` | `start` / `state` / `end` / `action` | quiz | host-authoritative Blitz Quiz |
| `game` (`g: 'chess'`) | `invite` / `accept` / `decline` | targeted | start a chess game (colors are fixed in the invite) |
| `game` (`g: 'chess'`) | `move` | targeted | `{ ply, move: { from, to, promotion? }, fen, san }` |
| `game` (`g: 'chess'`) | `reject` | targeted | receiver refused a move (illegal, out of turn, wrong ply, or FEN mismatch → desync) |
| `game` (`g: 'chess'`) | `resign` | targeted | resign |

Renderer ↔ worker uses the same idea (every command and event for a room carries its `room` id): commands `create`, `join`, `leave`, `invite-check`, `peer-block`, `peer-unblock`, `chat`, `call-join`, `call-leave`, `signal`, `game-start`, `game-action`, `game-end`, `chess-invite`, `chess-accept`, `chess-decline`, `chess-move`, `chess-resign`, `chess-new`, `state`; events `room-opened`, `room-meta`, `room-full`, `room-closed`, `join-error`, `security`, `blocked`, `status`, `peers`, `chat`, `call`, `signal`, `game`, `chess`, `toast`, `worker-*`.

A chess `move` is accepted only if it is for the current game, from the player whose turn it is, the next ply, legal, and produces the same FEN. Otherwise the receiver replies `reject`. A legal move with a different FEN flags a desync and blocks play until a rematch.

## Security

PearUp has no server, so the **invite is the only thing keeping strangers out**. This is what protects a room.

### Invites

- **Default: 6 random words** from the 2048-word BIP39 English list. Each word is drawn uniformly at random, so the invite carries 6 × 11 = **66 bits of entropy** (about 7.4 × 10¹⁹ possibilities). There is no checksum, so every word counts.
- **High security: 12 words** = **128 bits**, with the normal BIP39 checksum (a typo is caught). Pick it when you create the room.
- You never choose the words yourself; the app generates them. The words can be shared as text, as a `pearup://join/word-word-…` link, or as a **QR code** (Invite button → copy words / copy link / save the QR as PNG).
- **The QR code is exactly as secret as the words.** Anyone who sees, photographs, or is sent either one can join the room. Share it only with people you trust, and don't post it publicly.
- Joining accepts the words in any case, separated by spaces, hyphens or commas, or a pasted `pearup://` link. A word that isn't on the list is flagged with the nearest suggestion ("Word 3 is not in the word list — did you mean …?"). **Scan QR** uses the webcam, or open a saved QR image; decoding is offline (vendored `jsQR`).
- Short human-chosen codes still exist, but only when you tick *Use a short code instead (not recommended)* and the app warns that they are guessable.

### Why a slow key derivation

A room's topic (its lookup address on the DHT) is public, so someone who sees it can test word guesses offline. To make each guess expensive, the words are run through **Argon2id (3 passes, 256 MiB, ≈ 0.5 s on a laptop)** before the topic and the room secret are derived (`lib/invite.mjs`), with distinct hash namespaces for each. You'll notice the half second when you create or join a room. A 66-bit invite at 0.5 s and 256 MiB per guess is out of reach for an attacker without a very large budget, but it is not unbreakable: for rooms that must stay private for a long time, use the 12-word option. The parameters are part of the protocol (`v3`); changing them changes every room's address.

### Proving you know the secret

On every new connection, **both sides must prove they hold the room secret before anything else is accepted** (`lib/auth.mjs`). Each side sends a keyed BLAKE2b MAC over the connection's Noise *handshake hash* and its own public key. That ties the proof to that one connection, so it can't be replayed on another connection or reflected back. A peer that sends anything else first, sends a wrong proof, or doesn't answer within 8 s is dropped, and gets no room name, roster, chat or game data. This is what stops a stranger who merely discovers the topic.

### Hardening against malformed input

Every incoming message passes through `lib/protocol.mjs` before anything uses it:

- a strict **schema** for each message type (ids, lengths, ranges, enums); unknown fields are dropped and only the cleaned copy is used or forwarded;
- a **64 KiB cap** per message line (a bigger line cuts the peer off), chat text and nicknames are length-capped and stripped of control characters;
- a **per-peer rate limit** (token bucket: bursts of 120, 60 messages/s sustained; large messages cost more); a peer that keeps flooding, or sends too many malformed messages, is disconnected and blocked;
- all handlers run inside try/catch, so a bad message can't crash the worker or the UI. The worker also has last-resort handlers, and the renderer ignores a failing event handler.

### Blocking a device

Hover a participant and press ⛔ to **remove and block** them. The block is by **public key**, enforced locally: the connection is closed, the key is refused by the swarm firewall from then on, and their messages and roster entries are ignored (including ones relayed by others). Blocked devices are listed under *Blocked on this device* with an **Unblock** button, and the list is saved with the room. Devices that are blocked automatically for flooding or oversized messages show up there too.

### What this does *not* protect against

- **Anyone who has the invite is a member.** A member can read the room, and (until messages are signed with lasting keys — see [What's on the way next](#whats-on-the-way-next)) could pretend to be another member in chat or chess. Blocking is local to your device and by per-launch key, so a blocked person who restarts the app gets a new key. If a room is compromised, create a new one.
- **Metadata.** The DHT sees that some key announced a topic from an IP address; peers in the room see each other's IP addresses (that is how P2P works). Chat, moves and calls are end-to-end encrypted.
- **The saved invite on your disk.** `rooms.json` in the app's data folder holds your room invites. It is written owner-only and, where the OS offers it (macOS Keychain, Windows DPAPI, Linux libsecret), encrypted with Electron's `safeStorage`. Without an OS keychain it is plain text.

## Rooms

- **Name.** The creator sets a room name. It travels to joiners inside the secure handshake and is shown in the header and the room list.
- **Member limit.** The creator sets the maximum number of members (default 8; 2 for a 1-on-1 or chess-only room). Existing members refuse a handshake beyond the limit and tell the joiner "room full", which the joiner sees in the app. **This is enforced cooperatively by the members already in the room — there is no server to count.** A modified client can ignore it, two people joining at the same instant can both slip in, and a returning member who restarted may briefly be counted twice until their old entry times out (~15 s). The invite is what actually keeps people out; the limit is a convenience.
- **Several rooms at once.** Each room runs its own swarm (its own key), so rooms are isolated. The sidebar lists your open rooms with unread counts; the **Rooms** screen lists everything you've saved (name, last used). **Leave** disconnects but keeps the room in your list; **Forget** removes it and its invite. Rooms that were open when you quit are re-opened at the next start. One call at a time: switching rooms ends a call in progress.
- The name and the limit are shared settings that members accept from each other; anyone holding the invite could in principle spoof them.

### Connection loss

A member whose connection drops without saying goodbye (lost internet, a phone hotspot that went away) stays in the participants list as **offline · reconnecting…** for 90 seconds and comes back by itself when the link returns. Offline members are not counted as online peers and do not use up a slot of the member limit; the same device reconnecting is never counted twice. In chess the board shows that the opponent disconnected, and moves wait until they are back.

## What was fixed

The original app never got past “Create / Join Room.” On this branch:

- **Join crash.** The topic was `crypto.discoveryKey(room code)`. That API only accepts a 32-byte Hypercore key, so every join threw and aborted the Bare worker. Topics are now `crypto.hash('pearup:room:' + code)` in `lib/topic.mjs`.
- **Error handling.** Failed async commands (join/leave) are caught and shown as toasts, instead of becoming an unhandled rejection that kills the worker. Bare `unhandledRejection` / `uncaughtException` are reported, not fatal.
- **CSP / STUN.** The page Content-Security-Policy now allows `stun:` and `turn:` so WebRTC ICE servers are not blocked.
- **Orphan workers.** The Bare worker leaves the swarm and exits when its IPC pipe closes, so quitting Electron no longer leaves a leftover `bare` process.
- **`package-lock.json`** is committed so installs stay reproducible.

The `upgrade` link in `package.json` is still a placeholder so `pear-runtime` can initialize; updates are **off** by default. Day-to-day use doesn't need it. To ship P2P OTA updates later: `npx pear touch`, put the `pear://…` link in `package.json`, and follow the `hello-pear-electron` guide.

## Known limitations

- **No ack/resend and slow reconnect after a network change.** A mid-session VPN disconnect lost one chat message; the connection took about 2 minutes to heal. See [What's on the way next](#whats-on-the-way-next).
- **No TURN / no relay.** Chat and games use Hyperswarm hole punching. Calls also need a WebRTC ICE path (STUN is configured; there is no TURN server). Restrictive symmetric NATs can still fail a call or, in the worst case, peer discovery, with no fallback yet. A `Binding request timed out` STUN log on one interface is usually harmless and does not affect chat or chess.
- **Chess sender identity is not cryptographically bound** (see [What's on the way next](#whats-on-the-way-next)).
- **No resume** after restart; a desync is detected but not auto-repaired — use rematch.
- Chat history is in-memory for the session.
- Rooms are capability-based: anyone with the invite can join and is a full member. Connections are end-to-end encrypted per peer. See [Security](#security).
- Roster is eventually consistent (~5–15 s worst case after a hard quit).
- The UI loads Tailwind from a CDN (works offline only if the stylesheet is already cached, or via `style.css` for the custom theme).
