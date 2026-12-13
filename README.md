# 🍐 PearUp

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
- **License:** [MIT](LICENSE)
- **Nostr:** `npub19dfd7w8zxfdfywqmqxpt92wq6tx4p0mvfqv6yuyg0cv9d7duj4uskuccks`
- **Primal profile:** [primal.net/s](https://primal.net/s)
- **Lightning:** `s@primal.net`

The in-app **About** dialog (button on the join screen and in the main header, and the native About menu) shows these details, two scannable QR codes (Primal profile and Lightning zap, same content as [TVFrame](https://github.com/sumeet2025/tvframe)), and live version numbers.

## Versions

This branch is **0.4.0**. See [CHANGELOG.md](CHANGELOG.md).

Installed versions from `package-lock.json`:

| Package | Version |
|---|---|
| PearUp | 0.4.0 |
| electron | 45.6.0 |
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
- [x] **Personal invites and an invite tree** (0.4.0): any member invites with their own one-time words, a signed who-invited-whom tree, admins, branch removal with a key change, spam reports with alerts and counters, and automatic owner rules — see [Invite tree rooms](#invite-tree-rooms-040)
- [x] **Trust points and report appeals** (0.5.0, not released yet): reports stake points and climb the invite tree one level at a time, peers outside the branch can vote, and the fixed spam limits are replaced by points — see [Spam reports and trust points](#spam-reports-and-trust-points)
- [x] `npm test` (194 tests) and an offline local-DHT flow (`npm run testnet`)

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

## Download

Ready-to-run installers are on the **[Releases page](https://github.com/sumeet2025/PearUp/releases/latest)**. You do not need Node, git or npm. Pick the file for your computer:

| Your computer | File to download |
|---|---|
| Windows 10 / 11 (64-bit) | `PearUp-Setup-<version>-win-x64.exe` |
| Mac with Apple Silicon (M1, M2, M3 and newer) | `PearUp-<version>-mac-arm64.dmg` |
| Mac with an Intel chip | `PearUp-<version>-mac-x64.dmg` |
| Linux, any distro (64-bit) | `PearUp-<version>-linux-x86_64.AppImage` |
| Linux, Debian / Ubuntu (64-bit) | `PearUp-<version>-linux-amd64.deb` |

(`.zip` versions of the Mac app are there too.) Not sure which Mac you have? Apple menu, then **About This Mac**: "Chip: Apple M…" is Apple Silicon, "Processor: Intel" is Intel. **These downloads are not code-signed.** A signing certificate (Windows) and an Apple Developer account (Mac) cost money each year, so for now your computer warns you the first time. The warning is expected and does not mean the file is damaged. Download only from this repository's Releases page.

### First run on Windows

1. Run the `.exe`. A blue **"Windows protected your PC"** (SmartScreen) window may appear.
2. Click **More info**, then **Run anyway**.
3. Follow the installer, then start **PearUp** from the Start menu.

### First run on a Mac

macOS Gatekeeper blocks apps from unidentified developers. Open the `.dmg` and drag **PearUp** to Applications, then either:

- **Right-click** (or Control-click) PearUp in Applications and choose **Open**, then **Open** again in the dialog; or
- try to open it once, then go to **System Settings, Privacy & Security**, scroll down to the message about PearUp and click **Open Anyway** (on macOS 15 and newer this is the way); or
- if macOS says the app is **"damaged and can't be opened"** (it adds a quarantine flag to downloads), clear the flag in Terminal and open it again:

  ```bash
  xattr -dr com.apple.quarantine /Applications/PearUp.app
  ```

You only have to do this once. The first time you start a call, macOS asks for camera and microphone permission.

### First run on Linux

**AppImage** (works on most distros):

```bash
chmod +x PearUp-*-linux-x86_64.AppImage
./PearUp-*-linux-x86_64.AppImage
```

If it complains about FUSE, install `libfuse2` (`sudo apt install libfuse2`; the package is `libfuse2t64` on Ubuntu 24.04 and newer), or run it with `--appimage-extract-and-run`. If it stops with a `chrome-sandbox` / "SUID sandbox" error (common on Ubuntu 24.04 and newer), run it once with `--no-sandbox`.

**.deb** (Debian, Ubuntu, Mint):

```bash
sudo apt install ./PearUp-<version>-linux-amd64.deb
```

then start **PearUp** from your applications menu.

### Where your data lives

Rooms, nicknames and your device identity are stored per user (Windows `%APPDATA%\PearUp`, macOS `~/Library/Application Support/PearUp`, Linux `~/.config/PearUp`). Uninstalling the app does not delete them.

If you already used a build that stored data under **PearTalk**, the first launch of 0.3.7 copies that folder into the new PearUp location (saved rooms, device identity, bans and Chromium's `Local State`) and leaves the old folder in place as a backup. On macOS and Linux the OS keychain item is named after the app (`PearTalk Safe Storage` before, `PearUp Safe Storage` after); the app decrypts the copied files with the old name and writes them again under PearUp. On Windows the key lives in `Local State` inside the folder, so the copy is enough. Profiles started with `npm run start:2` (or `--storage`) stay in that folder and are not moved.

### Building the installers yourself

```bash
npm ci
npm run dist:linux     # or dist:win / dist:mac (build on that OS)
```

The files appear in `dist/`. electron-builder is configured in `electron-builder.js`; the Bare worker, `lib/`, `renderer/` and the native prebuilds are shipped unpacked (no `app.asar`) because the worker runs in a separate Bare process that reads them straight from disk. `npm run smoke -- <path-to-executable>` starts a built app and checks that the worker comes up.

**Publishing a release (maintainer).** Set the version in `package.json` and `CHANGELOG.md`, merge to `main`, then:

```bash
git checkout main && git pull
git tag v0.3.7          # must equal package.json's version
git push origin v0.3.7
```

The **Release** workflow builds all three platforms and attaches the files, with the matching `CHANGELOG.md` section as the notes. Pull requests run the same builds (without publishing) through the **Build** workflow.

## Prerequisites

- [Node.js](https://nodejs.org/) **22 or later**, and npm. **22.21+ or 24 LTS** is recommended: it silences the `EBADENGINE` notices from `bare-module-lexer` and `bare-type-stripper`. The app still runs on earlier Node 22 (for example 22.13). The `engines` field is `>=22` and is not strict, so an older 22 does not fail the install.
- [Git](https://git-scm.com/) ([Git for Windows](https://git-scm.com/download/win) on Windows)

`npm install` then the first `npm start` downloads Electron (~100 MB) and native prebuilds — the first run takes a minute. (From Electron 42 on, the binary is fetched the first time you start the app, not during `npm install`.)

**Do not run `npm audit fix --force`.** It rewrites `package.json` and `package-lock.json`, which can block a later `git checkout` or `git pull`. The audit warnings on 0.3.2 were from Electron 37 and are cleared in 0.3.3 (`electron@45.6.0`). If `npm audit` still reports something after a `git pull` and `npm install`, leave the files alone and say so rather than force-fixing.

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

Each window needs its own storage folder (its own identity and Chromium cache). In a second terminal / PowerShell window, from the same `PearUp` folder, run either of:

```bash
npm run start:2
```

or the shorthand:

```bash
npm start 2
```

(`npm run start:3` / `npm start 3`, and 4, for more windows.)

Do not start a second window with a plain `npm start` while the first is still open: both would share the default profile. PearUp now refuses that — it focuses the window that is already open and tells you to use `start:2`. (On Windows that shared-profile case used to print `Unable to move the cache: Access is denied` and `Gpu Cache Creation failed`, and one window would get a temporary identity, so it could look like a duplicate "Owner" in the participants list. An office network is not the cause.)

In 0.3.3–0.3.4 a single window could also show "Could not load your saved device identity… (timed out waiting for the saved identity)" when you opened a saved room. That was a bug in the identity loader (it did not wait for the async read), not a second window. I fixed that in 0.3.5: the saved identity is awaited before the room opens, and a failed read never overwrites the saved file with a temporary key.

1. In window A, pick a nickname and a room name, click **Create room**. The room's **Invite** button shows the 6 words and a QR code.
2. In window B, pick a nickname, paste the **same words** (or the `pearup://` link, or use **Scan QR**), click **Join room**. Within a few seconds both sidebars should list two participants.
3. Chat both ways, then play chess (below).

#### Several windows from one terminal: `npm run multi`

Instead of opening one terminal per window, start them all from one terminal:

```bash
npm run multi -- Admin User2 User3 User4   # one window per name
npm run multi -- 4                         # 4 windows labelled 1, 2, 3, 4
```

- Every log line starts with the window's name in its own colour, e.g. `[User2] …`.
- Each window's title bar shows its name (`PearUp — User2`), and so does a small "Window: …" tag on the start screen and at the bottom of the sidebar. Plain `npm start 3` shows `PearUp — 3` too.
- The windows open slightly offset from each other, so they don't stack exactly (`--no-cascade` turns that off).
- **Ctrl+C** in that terminal closes all the windows. Closing one app window only stops that one; the others keep running.
- Extra flags are passed to every window, e.g. `npm run multi -- 3 --bootstrap 127.0.0.1:49736`.

Which saved profile (identity, rooms) each window uses:

| Command | Profile folder |
|---|---|
| `npm start` | the default profile |
| `npm start 2` … `npm start 9` | `./.instances/2` … `./.instances/9` |
| `npm run multi -- 4` | window **1** = the default profile (same as `npm start`); windows **2**, **3**, **4** = `./.instances/2` … `./.instances/4` (same as `npm start 2` …) |
| `npm run multi -- Admin User2` | `./.instances/Admin`, `./.instances/User2` (made from the name, so rerunning with the same names reuses the same identities) |

So if you tested before with `npm start`, `npm start 2`, …, `npm run multi -- 4` brings back those same test identities. Named windows are new profiles unless the name is a single digit 2–9.

On some systems (notably Windows) two local windows can't share one webcam. Use **Audio call** for a same-machine call test, or run the two instances on two machines for video.

### Two machines

Install as above on each computer and share the invite (the words or the QR code). Machines need internet access (Hyperswarm DHT + UDP hole punching). On the same LAN, discovery is usually almost instant. This has been tested on two Windows PCs on the same WiFi and on separate networks (phone hotspot + US VPN); see the [manual test log](#manual-test-log-2-dec-2026). Some strict routers or corporate firewalls can still block hole punching, and there is no relay fallback yet.

### Offline / no public DHT (local testnet)

Useful when you are offline, or to isolate tests from the public DHT:

```bash
npm run testnet                                   # terminal 1 — prints 127.0.0.1:49736
npm start -- --bootstrap 127.0.0.1:49736          # terminal 2
npm start 2 -- --bootstrap 127.0.0.1:49736        # terminal 3  (or npm run start:2)
```

On Windows PowerShell the same commands work. Leave `npm run testnet` running while the app windows are open.

### Automated tests

```bash
npm test
```

Covers topic derivation, two Hyperswarm peers discovering each other and chatting on a local HyperDHT testnet, room isolation, chess rules (illegal / out-of-turn / wrong ply / desync / promotion / mate / resign), a full chess game over the swarm including rejected bogus moves, an end-to-end run through two real Bare workers, and the invite tree (signatures, tree checks, removal permissions, single use and expiry, key change without the removed branch, members reached through another member, spam reports, counters, automatic rules, false reports, undo, wrong-guess limits and the legacy upgrade).

## How to play chess

Both peers run the same rules library and check **every** move. There is no host; a bad or out-of-turn move is rejected, and a legal move that produces a different position flags a desync (start a rematch).

1. Both join the same room.
2. Open the **Games** tab → **Chess** (games are only there, not in the sidebar). Pick the opponent and click **Play chess**. The other side clicks **Accept** (or **Decline**). Blitz Quiz is next to it: **Start Blitz Quiz**.
3. Click a piece to see legal moves, then click a target square. Choose the promotion piece in the dropdown *before* promoting a pawn.
4. **Resign** ends the game. **Rematch** starts a new one with colors swapped.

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
│   ├── identity.mjs      # device identity, handshake signature, signed ban lists and key changes
│   ├── identity-store.mjs # where the profile's identity is kept (Electron main only)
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
| `sys` | `hello` | direct | identify on a new connection; carries the device identity key and its signature for this connection, the room name and member limit, and the owner key this peer knows |
| `sys` | `roster` | gossip | who is in the room; each member's own entry carries its device identity key and a signature over the room and member id, so members that are not directly connected still learn who it is |
| `sys` | `bans` | gossip + on connect | the owner-signed, numbered ban list |
| `sys` | `removed` | direct | tells a banned device why it was refused (carries the signed list) |
| `sys` | `rotate` | gossip | owner-signed notice with the new room words (key change) |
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

Renderer ↔ worker uses the same idea (every command and event for a room carries its `room` id): commands `create`, `join`, `leave`, `invite-check`, `peer-block`, `peer-unblock`, `peer-ban`, `peer-unban`, `rotate-words`, `restore`, `set-identity`, `chat`, `call-join`, `call-leave`, `signal`, `game-start`, `game-action`, `game-end`, `chess-invite`, `chess-accept`, `chess-decline`, `chess-move`, `chess-resign`, `chess-new`, `state`; events `room-opened`, `room-meta`, `room-full`, `room-closed`, `room-state`, `room-rotating`, `removed`, `bans`, `join-error`, `security`, `blocked`, `status`, `peers`, `chat`, `call`, `signal`, `game`, `chess`, `toast`, `worker-*`.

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

### Device identity

Hyperswarm's connection keys change every time a room is opened, so they can't recognise a returning person. Each app profile therefore has one **long-lived device identity** (an Ed25519 key, `identity.json` in the app's data folder; encrypted with the OS keychain where available, otherwise owner-only). Every connection proves it in the handshake: the hello message carries the identity's public key plus a signature over *this connection's* Noise handshake hash, both connection keys and the sender's app id (`lib/identity.mjs`). A peer that claims someone else's identity, or skips the step, is cut off. Blocks and bans are keyed by this identity, so they survive leaving, rejoining, a new nickname and a new connection.

### Two different ways to remove someone

| | **⛔ Block on this device** (anyone) | **🔨 Ban from the room** (owner only) |
|---|---|---|
| Who it affects | only you | every member |
| Effect | you disconnect them and ignore them; their messages never reach you, even when relayed. They can still talk to other members | they are removed for everyone and every member refuses their handshake, chat, calls and games |
| Survives rejoin / new name | yes (by device identity), also after restarting the app (saved with the room) | yes, and it keeps working while the owner is offline (every member holds the signed list) |
| Undo | *Blocked on this device only* list → **Unblock** | *Room owner* panel → **Unban** |
| What the person sees | nothing special (they just can't reach you) | **Removed by owner** |

### Owner bans

- **The owner** is the identity that created the room. Its public key is shared with everyone in the hello message after the handshake, and each member **pins the first owner key it sees** for that room (saved with the room). Only that key can sign bans and key changes.
- The owner bans a device from the participants list (🔨). The **ban list is signed by the owner**, numbered (a newer number replaces an older one), bound to the room, passed on from member to member, **saved with the room**, and **applied on every connection**: a banned identity's handshake is refused with a signed "removed" notice, and anything it sent is ignored. **Members only accept ban lists signed by the pinned owner**; anything else is dropped and reported. A forged "you were removed" notice is ignored too, because the signature does not check out.
- **Unban** from the owner panel publishes a newer list without that device. The person has to rejoin with the room words.
- In shared-words rooms only the owner can ban. Invite tree rooms add admins and inviter removal (see [Invite tree rooms](#invite-tree-rooms-040)).

### Kick and rotate: the only full guarantee

A ban is tied to a device identity. **Someone who deletes their profile (or reinstalls) gets a new identity and is no longer banned**, and nothing without a server can stop that, because the room words are all a new device needs. The only complete way to lock a person out is to **change the room words**:

- The owner presses **🔑 Kick & rotate words**. The app generates new words and sends them to everyone currently connected over the already authenticated, encrypted connections, signed by the owner. Members check the signature and the new room id, then **move to the new room automatically** (their saved entry is replaced; local blocks and the ban list come along).
- Banned devices are not sent the new words. If a banned device is still connected (for example reached only through another member) and receives the notice anyway, it sees itself on the ban list, does not follow, and leaves. Members who were offline at that moment, or in the middle of a long network drop, don't get them either and need the new words from the owner.
- To remove someone who came back with a new identity: ban their new identity (🔨), then rotate. That is the only way to guarantee they are out.

### Limits of owner control without a server

- Who the owner is comes from the first claim a member sees, then it is pinned. Someone who is first on the network and lies about it could mislead a *new* joiner; share the words only with people you trust, and treat a "device claimed to be the owner" warning as a red flag. Members who already pinned the real owner ignore the lie.
- Bans are enforced by every member's app. A modified app can ignore them, but it cannot make *other* members accept a banned device.
- The owner's own identity is the key to the room. If the owner deletes their profile, nobody can ban or rotate any more; create a new room.

### What this does *not* protect against

- **Anyone who has the invite is a member.** A member can read the room, and (until chat and moves are signed with the device identity too — see [What's on the way next](#whats-on-the-way-next)) could pretend to be another member in chat or chess. Blocks and bans follow the device identity, but a person who discards their identity is a stranger again; only **Kick & rotate** (above) fully locks them out. If a room is badly compromised, create a new one.
- **Metadata.** The DHT sees that some key announced a topic from an IP address; peers in the room see each other's IP addresses (that is how P2P works). Chat, moves and calls are end-to-end encrypted.
- **The saved invite on your disk.** `rooms.json` in the app's data folder holds your room invites. It is written owner-only and, where the OS offers it (macOS Keychain, Windows DPAPI, Linux libsecret), encrypted with Electron's `safeStorage`. Without an OS keychain it is plain text.

## Invite tree rooms (0.4.0)

New rooms use **personal invites** by default (*Room type → Personal invites + invite tree* on the create screen). Old shared-words rooms still work and can be upgraded once (see below).

### How a personal invite works

- **The room key is hidden.** The room has a random 256-bit key that nobody types or sees. It only travels over connections that are already end-to-end encrypted and authenticated. The topic and the connection proof come from this key (`lib/tree.mjs` → `roomKeys`).
- **Any member can invite** (if they still have invite rights, see below). **Invite** at the top is the one place to make an invite. It opens a dialog: pick **Personal invite** (6 or 12 words, with a validity) or, for the owner and admins, **Group link**. A personal invite is 6 or 12 fresh BIP39 words, the same QR code, and a `pearup://join/…?t=…` link, with an expiry (1 hour, 1 day or 7 days; 30 days or 1 year for 12 words). The link also carries a signed **ticket** (the inviter's note), so the joiner can check that the room, the inviter and the expiry match before connecting. A used or expired invite is never shown again; **Make another** in the dialog makes a new one, and the Invites tab lists the open ones with *Show*. Clicking the room name opens the invite tree; it never makes an invite. In a shared-words room that has not been upgraded, **Invite** still shows the room's words, which join the same room.
- **The inviter signs a note in the room**: a fingerprint of the words, the inviter's id, the expiry and "works once". The note is passed on to every member. The words themselves are never sent anywhere.
- **Joining.** The joiner derives a lookup topic from the words (Argon2id, as before) and finds *any* online member who holds the note. That member acts as a gate: both sides prove the invite secret with the usual keyed MAC over the Noise handshake, the joiner signs a **join** record with its device identity *and* a key that only the words can produce, the gate checks it against the tree, stores it, passes it on, and only then hands over the room key. Then the joiner moves into the real room. The inviter doesn't need to be online, only one member who has the note.
- **Group links (owner and admins only).** In the **Invite** dialog the owner and admins also get a **Group link** choice: pick how many people can use it (5, 10, 25, 50 or no limit) and how long it is valid (1, 7 or 30 days), then 6 or 12 words. It looks like a personal invite (words, QR code, `pearup://` link) and is labelled *Group link · up to N people · until <date>*. You can also give the link an optional **name** (up to 40 characters, like "Family"). The name is part of the signed link record, and it shows in the invite dialog, the Invites list, the log (*joined via group link 'Family'*) and the tree inspector. Links without a name look as before. If the link allows more people than the room still has room for, the dialog says that the room's member limit always wins. You can also give the link an optional **name** (up to 40 characters, like "Family"). The name is part of the signed link record, and it shows in the invite dialog, the Invites list, the log (*joined via group link 'Family'*) and the tree inspector. Links without a name look as before. If the link allows more people than the room still has room for, the dialog says that the room's member limit always wins. Many people can join with the same words, and each one goes **under the person who made the link** in the tree, so spam from a group link counts against that branch like any other invite. The log records which group link each person used. A group link is just a signed invite note with a use limit. Every device counts the uses from the signed log, so all of them agree: the first N valid joins in log order get in, and a later one is refused with the same *already used, expired, or isn't valid* message. Removing a member does not free a place. The creator, the owner and any admin can **Revoke** it from the **Invites** tab, which lists every group link with its uses (N / limit) and who joined through it; people who already joined stay. A group link record signed by anyone who is not the owner or an admin when they made it, or one that lives longer than 30 days, is ignored by every device, and a link stops working if its creator is later demoted or removed. Plain members cannot make one, and personal invites stay one use for everyone. As with personal invites, the words alone are enough; the `?t=…` part of the link is optional. One limit: if two people redeem the last place at the same moment, the log order decides who gets it, and the other is told the link is used up.
- **Single use.** The first valid join consumes the invite for every member (it is in the shared tree). A second person with the same words is refused. A cancelled or expired invite stops working too, and so do the open invites of a member who was removed. Joining with the words, or with a link whose `?t=…` part was deleted, never opens a new room: the joiner looks for a member who can let them in for up to about 15 seconds (*Looking for the room…*), and if nobody does, they stay on the join screen with *This invite was already used, has expired, or isn't valid. Ask for a new one.*
- **Wrong-guess limits.** A connection key that sends 3 wrong proofs is refused for the session. After 10 wrong proofs in 10 minutes, the device stops answering invite lookups for 10 minutes (shown as a security notice). Each device announces at most 32 open invites.

### The tree

- Every room has a **signed, replicated log** of who invited whom: the owner's genesis record, invite notes, joins, roles, removals, reports and settings. Each record is signed by its author's device identity and bound to the room; any member can check the whole tree on their own without the owner, in any order, and records that break the rules are ignored the same way by everyone. Members sync it with a digest on connect and gossip new records.
- **🌳 Invite tree tab**: sub-tabs **Tree**, **Invites (n open)**, **Reports** (when there are any), **Rules ⚙** (the owner edits the four thresholds; admins read them) and **Log**, (invites are made with **Invite** at the top). The Tree shows a compact list (👑 owner, 🛡️ admin, online dot, *n peers*, *removed*, and badges only for open reports and confirmed spammers) and an inspector for the person you click: who invited them, their numbers against the room's thresholds, and only the actions you may use. Open invites have Show / Cancel next to the expiry; used ones are behind *Show used*. The **owner and admins see the whole tree**, with counters and the full log. A regular member only sees **themselves and the people they invited** (and those under them), plus a line *Invited by …*. The log and the moderation list follow the same rule. You can still report anyone in the room from the participants list or a chat message (🚩). Staff also see the moderation list and the owner sees the settings.

### Roles and removing people

- **Owner** (created the room) can appoint **admins** (owner-signed role records).
- **Remove** (🔨 in the participants list, or in the tree): the owner and admins can remove anyone below them (admins can't remove other admins or the owner). An inviter can remove people **they** invited, directly or further down their branch, but never anyone above them or an admin.
- **Remove branch** also removes everyone that person invited, with **keep** options (pick people inside the branch to keep, with their own invitees).
- Every removal is signed and logged. **The owner can undo any removal** (*Undo removal*).
- **The key changes after a removal.** As soon as someone is removed, the remover's app makes a new room key and sends it, signed, to everyone except removed members. Removed members never get it, and every member refuses them anyway. A member who was away gets the new key from anyone still on the old one when they come back.
- **Invite rights**: the owner and admins can stop someone from inviting without removing them (*Stop invites* / *Allow invites*), and set a per-member invite limit (default 10).
- I did not build newcomer probation; it was optional.

### Spam reports and trust points

Since 0.5.0 a report goes up the invite tree one level at a time, and every member has **trust points** that every device works out the same way from the signed log. This replaced 0.4.0's fixed limits (2 spammers: no invites, 5: removed, 3 false reports: no reports).

**Trust points**

| | Points |
|---|---|
| Everyone starts with | 100 |
| Filing a report (the stake) | −5 |
| Your report is confirmed | +5 back, plus 5 |
| Your report is dismissed for good | the stake is gone |
| Appeal to the next level | −10, then −20, −30 … (paid back when the report is confirmed) |
| A higher level overturns your verdict | −15 |
| Someone you invited is removed for spam | −30 (back if the owner undoes the removal) |
| Under 50 | you can't invite |
| Under 20 | you are flagged for the owner and admins |
| Under 5 | you can't report |

These are the defaults. **The owner can change every number** (see *Report settings* below). **The room owner is never scored**: no stake, no appeal fee, no penalty for inviting a spammer, nothing, whatever happens in the room; the app shows the owner as "owner" with no number. Admins are scored like everyone else, but the limits don't apply to them. The owner can still let one member invite or report whatever their points (*Allow invites anyway*, *Allow reports anyway*). Nobody is removed automatically any more: a flagged member shows up for the owner and admins, who decide.

**How a report moves**

1. Any member can **🚩 report** a member (from the tree) or a chat message, if they can cover the 5-point stake. At most 5 of a member's reports can be waiting at once. Only the reporter sees the *Reported as spam* confirmation.
2. The report goes first to the reported member's **inviter** (level 1). They see it in the tree and in the Reports tab with **Spam** and **Not spam**. *Spam* can also remove the member.
3. If they say *Not spam*, the reporter can **appeal** one level up the invite chain (the inviter's inviter, and so on), until it reaches **the owner and admins**. Appeals cost 10, then 20, then 30 (the first cost plus the same step each time).
4. When a higher level says *Spam*, the reporter gets every stake back plus 5, and **every judge below who said *Not spam* loses 15**. When the owner or an admin says *Not spam* after a lower *Spam*, the reporter gives the payout back and the judges who said *Spam* lose 15.
5. The owner and admins can step in at any level, and their verdict is final. The owner can overturn an admin.
6. **Votes.** A few members at the same depth in the tree as the current level's judge, picked at random from **outside the reported member's branch** (up to 5 per level), can vote to send the report up. Votes count by the voter's points (100 points = 1 vote, at most 1.5); 3 full votes move the report up a level for free. People from the reported branch can't vote, so a spammer can't build a branch that shields other spammers.
7. Removing someone for spam also says *Spam* on the reports about them that the remover can decide, so the reporters get their points back.

**Who can see what**

- The reported member never sees the report or who filed it.
- The report is a signed record in the replicated log. Because points must come out the same on every device, **the reporter is public in the log** (they sign the report, and their points move), and so is anyone who gives a verdict, appeals or votes. **Who was reported, the message and the reason are sealed**: encrypted with a random key that is sealed (libsodium sealed box) to each reader's device key: the owner and admins, the inviters above the reported member, the voters, and the reporter.
- The record also carries salted hashes of who may judge each level and who may vote, so every device can check a verdict or vote came from the right person without learning who the others are.
- In the app, points show only to the member themselves and to the owner and admins, and anything about a report (log lines included) shows only on devices that can read it.
- What leaks to someone reading the raw log with a modified app: who filed a report, when, who acted on it, and how many inviter levels sit above the reported member (the length of the judge list), which hints at how deep they are in the tree.
- Limits: a judge appointed after the report can't read it (the reporter can appeal past them); the voters are picked when the report is filed; times are the authors' clocks.
- Reports filed with 0.4.0 still show and can still be dismissed or reopened as before, but they don't move points.
- **Everyone in a room needs 0.5.0.** A 0.4.0 app ignores the new records, so it would show different points and limits.

**Counters** for the owner and admins in the tree: points, reports received, confirmed and removed per member, confirmed spammers each inviter brought in, reports each member made and how many ended *not spam*, *not spam* verdicts given and how many were overturned, and per-branch totals.

### Room settings

### Report settings

In the **Rules** sub-tab everyone can read the report settings and the trust points rules in words; **only the owner can change them**. Members see the same inputs greyed out.

| Setting | Default | Allowed |
|---|---|---|
| Report stake | 5 | 0 – 50 |
| Confirmed bonus | 5 | 0 – 50 |
| First appeal costs / each further appeal costs more by | 10 / 10 | 0 – 100 each |
| Overturned judge loses | 15 | 0 – 100 |
| Inviter of a member removed for spam loses | 30 | 0 – 100 |
| No invites under | 50 points | 0 – 100 |
| Flagged under | 20 points | 0 – 100 |
| Least points needed to report (never below the stake) | 5 | 0 – 100 |
| Voters per level | 5 | 0 – 10 |
| Votes needed to skip a level | 3 | 1 – 10 |
| Most open reports per person | 5 | 1 – 50 |
| Invites per member (0 = no limit) | 10 | 0 – 1000 |
| Admins can give more invites (checkbox) | off | off / on |

**Reset to defaults** puts all of them back. A change is a signed `rules` record in the log, from the owner only (anyone else's is ignored on every device). It applies **from that point in the log onward**: points already given or taken stay as they were, a report keeps the stake it was filed with, a payout reversal takes back exactly what was paid, and a spam removal that is undone gives back exactly what it took. Thresholds (no invites, flagged, can't report) are checked against the settings in force at the time, so lowering one lets people through again from then on. A rules record dated earlier than other records is applied in date order, like every record, so it can change what came after its date. Out-of-range values are refused on every device (the app clamps them before signing). 0.4.0's *Room settings* record still reads, but only the invite limit comes from it.

### Invites: what the count means, and giving more

A member's **invites made** (shown in their card as *Invites created by them*, for example `3 / 10`) counts **only the invites that member created themselves**, whether the invite was used, never used or cancelled. It does **not** count the branch below them: when someone they invited invites another person, that uses the invitee's invites, not theirs. The member sees their own number as *Invites you have left*. An invite that is cancelled still counts, because it was made; the owner can give invites back (below). The owner and admins have no limit.

On a member's card the owner sees two actions:

- **Give more invites (+N)** (N from 1 to 100, set next to the button) adds N invites on top of the quota for that member. Extras add up to at most 1000.
- **Reset invites** sets their count of invites made back to 0 and drops any extra invites, so they have the full quota again.

Each one is a signed record in the log (`invgive`, `invreset`) and shows in the log list, and every device applies it the same way, in the usual date order. The owner can use them on any active member except themselves (they have no limit anyway). The owner setting **Admins can give more invites** (Rules tab, **off** by default) lets admins use both actions as well, with the same limit: never on themselves and never on the owner. Admins' records are ignored while the setting is off, and when it is switched off again they stop counting from that point on.

### Who the owner invited

Every member can see which members the owner invited directly: a small **Invited by owner** mark on their row in the tree and a line *Invited by the owner: …* above it. This is the same for everyone, not only for admins, and it names only people the owner invited (not members who came over from an old room). It doesn't show anyone else's branch.

### Upgrading an old shared-words room

The owner of a 6/12-word room presses **🌳 Upgrade to personal invites** (owner box). The app makes a new tree room with a new key, adds every current member to the tree under the owner (marked *legacy*), and sends a signed upgrade notice to everyone online. Members check it against the owner they pinned and move over automatically. The old words stop working after that; members who were offline get the notice the next time they open the old room while anyone else is in it. **Everyone needs 0.4.0**: a 0.3.x app can't follow the upgrade (or join a tree room at all).

### Limits

- If a member who is already in the room uses someone else's invite (for example an old profile with a new invite), they are let back in, the tree does not change and the invite stays unused; both sides see a note saying so. A join is always filed under the member who made the invite, no matter which member let the newcomer in.
- The branch-only tree view is only what the app shows. The signed log is still copied to every member, so it is not hidden from a modified app. There is no extra encryption of other people's branches.
- Being in the room is still proven by the room key. The tree adds accountability and removal: a member who isn't in the tree (for example a device that got the key from a modified app) is shown as *not in the tree* in the participants list, and the owner or an admin can remove them.
- Times in records are the author's clock. Records more than 10 minutes in the future are refused, but a member could backdate a record; quotas limit what that buys.
- Open invite secrets are copied to members (any member can be the gate), so a member can see an open invite's words in memory. They can't use it for someone else's name: a join must be signed with the joiner's own identity and the key from the words, and it uses up the invite.
- Two removals at the same moment can both change the key; the higher key number wins, and on a tie the smaller key hash, so the room settles on one key.

## Rooms

- **Name.** The creator sets a room name. It travels to joiners inside the secure handshake and is shown in the header and the room list.
- **Member limit.** The creator sets the maximum number of members (default 8; 2 for a 1-on-1 or chess-only room). Existing members refuse a handshake beyond the limit and tell the joiner "room full", which the joiner sees in the app. **This is enforced cooperatively by the members already in the room — there is no server to count.** A modified client can ignore it, two people joining at the same instant can both slip in, and a member who dropped is shown offline and does not use a slot (see Connection loss). The invite is what actually keeps people out; the limit is a convenience.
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
- Shared-words rooms are capability-based: anyone with the invite can join and is a full member (invite tree rooms use one-time personal invites). Connections are end-to-end encrypted per peer. See [Security](#security).
- Roster is eventually consistent (~5–15 s worst case after a hard quit).
- The UI loads Tailwind from a CDN (works offline only if the stylesheet is already cached, or via `style.css` for the custom theme).
