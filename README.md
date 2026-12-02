# 🍐 PearTalk

**Serverless P2P chat + audio/video calls + games (chess, Blitz Quiz)** — a Keet-style desktop app built on **Pear Runtime + Electron + Hyperswarm**, following the official `hello-pear-electron` template architecture.

No accounts. No servers. A room code is all you share.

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

## Architecture decisions

1. **Three layers, strict separation.** All networking lives in the **Bare worker** (`workers/main.mjs`). The Electron main process only boots `pear-runtime`, spawns the worker (`pear.run`), and shuttles newline-delimited JSON between worker and renderer. The renderer never touches the network directly — it sends commands through `window.app`.
2. **One swarm, multiplexed channels.** Chat, call signaling/control, and game actions all ride the *same* Hyperswarm Noise streams as JSON envelopes `{ ch: 'sys'|'chat'|'call'|'game', … }`, so everything runs simultaneously on a single room connection.
3. **Room Code → topic.** `topic = hypercore-crypto.hash('pearup:room:' + code.trim().toLowerCase())` (`lib/topic.mjs`) — a deterministic 32-byte topic from any string. Same code = same room, for 1v1 or groups. (An earlier version called `discoveryKey()` here, which only accepts a 32-byte key and crashed the worker on every join.)
4. **Roster gossip.** Presence is exchanged as timestamped roster reports (heartbeat every 5 s, TTL 15 s, self-reports win, tombstones on explicit leave) with uid-deduped flooding — so the participant list, call roster, and chat work even when the swarm isn't a perfect full mesh, and join/leave is handled gracefully.
5. **Calls = WebRTC mesh, signaling over the swarm.** Call participation is carried in the roster; WebRTC offers/answers/ICE candidates are routed as targeted `call/signal` messages over the encrypted P2P connections. Media itself flows via WebRTC's own ICE/DTLS (host candidates on LAN, public STUN across NAT). The peer with the smaller id offers first — no glare. 1v1 and group calls are the same code path (mesh scales fine to ~4–6).
6. **Host-authoritative games.** Whoever starts the game becomes the Host: their worker validates every action and is the *only* broadcaster of game state. State is **sanitized** — the correct quiz answer never leaves the host before the reveal phase. If the host leaves, the game aborts cleanly on every client.
7. **Game = "Blitz Quiz".** 5 multiple-choice questions, everyone answers at once (2–4 players), 100 pts + up to 50 speed bonus. Fast, voice-friendly, and multiplayer out of the box.
8. **Chess = no host.** Each player's worker runs [chess.js](https://github.com/jhlywa/chess.js) and validates *every* move — its own and the opponent's. A move is a small message `{ ply, move: { from, to, promotion? }, fen, san }`. The receiver accepts it only if it is for the current game, from the player whose turn it is, the next ply, legal, and produces the same FEN. Otherwise it replies `reject`; a legal move that yields a different FEN flags a **desync** and blocks play until a rematch. Colors are fixed in the invite; rematch swaps them.

## Project layout

```
peartalk/
├── package.json          # scripts + deps (pear-runtime, hyperswarm, b4a, hypercore-crypto)
├── electron/
│   ├── main.js           # PearRuntime boot, BrowserWindow, worker spawn, IPC bridge
│   └── preload.js        # exposes the clean window.app API
├── renderer/
│   ├── index.html        # layout (Tailwind via CDN)
│   ├── style.css         # theme, tiles, game board (works even if CDN is blocked)
│   └── app.js            # UI state, WebRTC mesh, chat, quiz + chess boards
├── workers/
│   └── main.mjs          # Bare worker: thin Bare.IPC shell around lib/room.mjs
├── lib/
│   ├── topic.mjs         # room code -> 32-byte Hyperswarm topic
│   ├── room.mjs          # ALL P2P logic: rooms, gossip, chat, signaling, games
│   └── chess-session.mjs # chess rules/validation per peer (chess.js)
├── scripts/testnet.mjs   # local HyperDHT for offline / same-machine testing
└── test/                 # node --test: topic, testnet chat, chess, Bare e2e
```

## Setup

**Requirements:** Node.js ≥ 18 (20+ recommended) and npm. First `npm install` downloads Electron (~100 MB) and native prebuilds — grab a coffee.

```bash
cd peartalk
npm install
npm start
```

> The `upgrade` link in `package.json` is a placeholder so the embedded `pear-runtime`
> updater can initialize (updates are **off** by default). To ship real P2P OTA updates
> later: `npx pear touch`, paste the printed `pear://…` link into `package.json`,
> and follow the `hello-pear-electron` deployment guide. Day-to-day dev needs nothing.

## Testing guide

### A. Two instances on one machine (fastest)

Each instance needs isolated storage (its own identity):

```bash
npm start        # terminal 1 — instance A
npm run start:2  # terminal 2 — instance B (uses ./.instances/2)
# npm run start:3 / start:4 for a 3rd and 4th instance
```

**1v1 flow:**

1. **A**: nickname `Ada`, keep the generated room code (e.g. `pear-x7k2q9`), click **Create / Join Room**.
2. **B**: nickname `Grace`, enter the *same* code, join. Within a few seconds both sidebars list 2 participants.
3. **Chat**: send messages both ways — self messages appear right-aligned.
4. **Call**: **A** clicks **📹 Video call** (grant permissions). **B** sees "A call is running" and clicks **📹 Video call** too → both video tiles connect.
   - Try **Mute** and **Stop video** — tiles show an avatar when video is off.
5. **Talk & Play**: *while the call is running*, **A** clicks **⚡ Start Blitz Quiz**. The game board appears under the video strip on both screens; the call keeps going.
   - Both answer each question (watch the ✓ chips), the host can **Skip question**, scores update on reveal.
6. After 5 questions: final scoreboard → **Play again** (host) or **Back to chat** (chat kept working the whole time — check the unread badge).
7. **B** clicks **Leave room** → **A** sees "Grace left" within seconds; the call tile disappears.

**Group flow (3–4 instances):** repeat with `start:3` / `start:4` — group chat, a 3–4-way mesh video call, and a 4-player quiz all run at once. Extra joiners beyond 4 become quiz spectators but can still chat and call.

> ⚠️ **One camera, two windows:** on some systems (notably Windows) two local instances
> can't share one webcam. Use **Audio call** for single-machine tests, or run the
> instances on two machines for full video.

### A2. Two instances without the internet (local DHT)

```bash
npm run testnet                                   # terminal 1: prints 127.0.0.1:49736
npm start -- --bootstrap 127.0.0.1:49736          # terminal 2
npm run start:2 -- --bootstrap 127.0.0.1:49736    # terminal 3
```

### Chess

1. Both join the same room code.
2. **Games → Chess** (or **♟️ Play chess** in the sidebar), pick the opponent, **Challenge**.
3. The other side clicks **Accept**. Click a piece to see its legal moves, click a target to move. Pick the promotion piece in the dropdown before promoting.
4. **Resign** ends the game; **Rematch** starts a new one with colors swapped.

### Automated tests

```bash
npm test
```

Runs topic derivation, two Hyperswarm peers discovering each other and chatting on a local HyperDHT testnet, chess rules (illegal / out-of-turn / wrong ply / desync / promotion / mate / resign), a full chess game over the swarm including rejected bogus moves, and an end-to-end run through two real Bare workers.

### B. Two or more machines

Same steps — install on each machine, share the room code out-of-band. Machines must reach the internet (Hyperswarm DHT + hole-punching handles NATs in most home/corporate networks). On the same LAN, discovery is near-instant.

### Things to try (graceful degradation)

- **Kill an instance mid-game** (`Ctrl+C`) → the game aborts everywhere with "The host left the room" if it was the host; roster expires within ~15 s worst case.
- **Join mid-call** → the roster gossip catches you up within ~5 s; click Video/Audio call to mesh in.
- **Join mid-game** → you become a spectator with live scores; you can still chat and call.
- **Reload the window** (`Ctrl+R`) → the renderer re-syncs full state from the worker (`state` command).

## Wire protocol (for hackers)

Envelopes over each Noise stream, one JSON object per line:

| channel | type | direction | purpose |
|---|---|---|---|
| `sys` | `hello` | direct | identify on new connection |
| `sys` | `roster` | gossip | presence + call participation heartbeat |
| `sys` | `leaving` | gossip | instant departure tombstone |
| `chat` | `msg` | gossip | room chat (uid-deduped flood) |
| `call` | `signal` | targeted | WebRTC offer/answer/ICE (`to` = peer id) |
| `game` | `start` / `state` / `end` | gossip | host → room (state is sanitized) |
| `game` | `action` | targeted | client → host (answers, skip, end) |

Renderer ↔ worker is the same idea over `Bare.IPC`: commands `join / leave / chat / call-join / call-leave / signal / game-start / game-action / game-end / state`, events `status / peers / chat / call / signal / game / toast / worker-*`.

## Known limitations (honest MVP list)

- **Chess sender identity is not cryptographically bound.** Messages carry a self-chosen peer id; we only accept chess messages over the direct connection to that peer when one exists. Signing moves with a persistent keypair is the next step (also needed for cards/poker).
- **Peer ids are per-launch**, so a game can't be resumed after a restart or disconnect. A desync is detected and blocks play, but there is no automatic resync yet — start a rematch.

- **No TURN server** — WebRTC needs some ICE path; on very restrictive symmetric NATs calls may fail while chat/games (which use Hyperswarm's own hole-punching) still work. Add a TURN server to `ICE_SERVERS` in `renderer/app.js` for production.
- Chat history is in-memory per session (Hypercore persistence is the planned upgrade — `pear.storage` is already plumbed to the worker).
- Rooms are capability-based: anyone with the code can join. Connections are E2E encrypted per-peer.
- Roster is eventually consistent (~5–15 s worst case after a hard kill).

## Roadmap hooks

- Persist chat + identity via Corestore at `pear.storage` (worker arg `Bare.argv[2]`).
- Add more games by registering new `game` sub-protocols — the host-authority scaffolding is game-agnostic.
- `npx electron-forge` packaging or Pear stage/provision/multisig deployment per the template docs.
