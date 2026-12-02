# 🍐 PearUp (PearTalk)

A Keet-like **P2P room** app: chat, optional audio/video calls, and a **Games** tab. No accounts and no central game server — a room code is all you share.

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

PearUp is a Keet-like P2P room app: chat, optional audio/video calls, and a Games tab (chess first). No accounts and no central game server — a room code is all you share.

- **Author:** [Sumeet](https://github.com/sumeet2025) ([github.com/sumeet2025](https://github.com/sumeet2025))
- **Repository:** [github.com/sumeet2025/PearUp](https://github.com/sumeet2025/PearUp)
- **License:** [Apache-2.0](LICENSE)
- **Nostr:** `npub19dfd7w8zxfdfywqmqxpt92wq6tx4p0mvfqv6yuyg0cv9d7duj4uskuccks`
- **Primal profile:** [primal.net/s](https://primal.net/s)
- **Lightning:** `s@primal.net`

The in-app **About** dialog (button on the join screen and in the main header, and the native About menu) shows these details, two scannable QR codes (Primal profile and Lightning zap, same content as [TVFrame](https://github.com/sumeet2025/tvframe)), and live version numbers.

## Versions

This branch is **0.2.0**. See [CHANGELOG.md](CHANGELOG.md).

Installed versions from `package-lock.json`:

| Package | Version |
|---|---|
| PearUp | 0.2.0 |
| electron | 37.10.3 |
| pear-runtime | 1.4.0 |
| bare-sidecar (embeds Bare 1.39.0) | 0.5.18 |
| hyperswarm | 4.17.2 |
| hyperdht | 6.37.0 |
| hypercore-crypto | 3.7.0 |
| chess.js | 1.4.0 |
| b4a | 1.9.0 |
| qrcode | 1.5.4 |

The About dialog also reports Electron, Chromium, Node and Bare versions from the running process.

## Status

### What works today

Automated tests and two Electron windows on a Linux local testnet; Sumeet also ran it on one Windows PC (`npm start` + `npm run start:2`) and on **two Windows PCs** — same WiFi, and over the internet (phone hotspot + US VPN). See [Manual test log (2 Dec 2026)](#manual-test-log-2-dec-2026).

- [x] Create / join a room by code (no crash)
- [x] Two peers discover each other and exchange chat
- [x] Two-player chess in the Games tab (challenge, accept, resign, rematch)
- [x] Both peers independently validate every chess move (chess.js); illegal and out-of-turn moves are rejected
- [x] Audio/video calls between two machines (WebRTC; signaling over the swarm), including during a chess match. Same-machine video can fail if one camera can't be shared — use audio, or two machines
- [x] **Real-internet test** — two Windows PCs on separate networks (one on a phone hotspot with a US VPN) connected P2P with no server; chat and video call worked
- [x] Blitz Quiz (host-authoritative; kept from the original app)
- [x] macOS, Linux, and Windows desktop (same Electron codebase). Holepunch/Hyperswarm/Bare run on all three, so a Windows player can join the same room as a Mac player
- [x] `npm test` (21 tests) and an offline local-DHT flow (`npm run testnet`)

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

1. In window A, pick a nickname, keep the generated room code (or type any phrase), click **Create / Join Room**.
2. In window B, pick a nickname, enter the **same** code, join. Within a few seconds both sidebars should list two participants.
3. Chat both ways, then play chess (below).

On some systems (notably Windows) two local windows can't share one webcam. Use **Audio call** for a same-machine call test, or run the two instances on two machines for video.

### Two machines

Install as above on each computer, share the room code. Machines need internet access (Hyperswarm DHT + UDP hole punching). On the same LAN, discovery is usually almost instant. This has been tested on two Windows PCs on the same WiFi and on separate networks (phone hotspot + US VPN); see the [manual test log](#manual-test-log-2-dec-2026). Some strict routers or corporate firewalls can still block hole punching, and there is no relay fallback yet.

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
│   ├── topic.mjs         # room code → 32-byte Hyperswarm topic
│   ├── room.mjs          # all P2P logic: rooms, gossip, chat, signaling, games
│   └── chess-session.mjs # per-peer chess rules (chess.js)
├── scripts/testnet.mjs   # local HyperDHT for offline / same-machine testing
└── test/                 # node --test
```

- **Layers.** The renderer never talks to the network. It sends commands through `window.app`. Electron main boots `pear-runtime`, spawns the Bare worker, and shuttles newline-delimited JSON. All networking lives in `lib/room.mjs` (so Node tests can run the same code).
- **Room code → topic** (`lib/topic.mjs`): `topic = hypercore-crypto.hash('pearup:room:' + code.trim().toLowerCase())`. Same code (ignoring case and surrounding spaces) is the same 32-byte Hyperswarm topic.
- **One swarm, multiplexed channels.** Chat, call signaling, quiz, and chess all ride the same Noise-encrypted streams as JSON envelopes `{ ch: 'sys'|'chat'|'call'|'game', … }`.
- **Chess has no host.** Quiz is still host-authoritative (the peer who starts it validates answers). Chess does the opposite: every device validates every move.

### Wire protocol

One JSON object per line on each stream:

| channel | type | direction | purpose |
|---|---|---|---|
| `sys` | `hello` | direct | identify on a new connection |
| `sys` | `roster` | gossip | presence + call participation |
| `sys` | `leaving` | gossip | instant departure |
| `chat` | `msg` | gossip | room chat |
| `call` | `signal` | targeted | WebRTC offer / answer / ICE |
| `game` | `start` / `state` / `end` / `action` | quiz | host-authoritative Blitz Quiz |
| `game` (`g: 'chess'`) | `invite` / `accept` / `decline` | targeted | start a chess game (colors are fixed in the invite) |
| `game` (`g: 'chess'`) | `move` | targeted | `{ ply, move: { from, to, promotion? }, fen, san }` |
| `game` (`g: 'chess'`) | `reject` | targeted | receiver refused a move (illegal, out of turn, wrong ply, or FEN mismatch → desync) |
| `game` (`g: 'chess'`) | `resign` | targeted | resign |

Renderer ↔ worker uses the same idea: commands `join`, `leave`, `chat`, `call-join`, `call-leave`, `signal`, `game-start`, `game-action`, `game-end`, `chess-invite`, `chess-accept`, `chess-decline`, `chess-move`, `chess-resign`, `chess-new`, `state`; events `status`, `peers`, `chat`, `call`, `signal`, `game`, `chess`, `toast`, `worker-*`.

A chess `move` is accepted only if it is for the current game, from the player whose turn it is, the next ply, legal, and produces the same FEN. Otherwise the receiver replies `reject`. A legal move with a different FEN flags a desync and blocks play until a rematch.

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
- Rooms are capability-based: anyone with the code can join. Connections are end-to-end encrypted per peer.
- Roster is eventually consistent (~5–15 s worst case after a hard quit).
- The UI loads Tailwind from a CDN (works offline only if the stylesheet is already cached, or via `style.css` for the custom theme).
