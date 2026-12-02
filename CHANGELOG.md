# Changelog

## 0.2.0 — 2 Dec 2026

The first working milestone on the `p2p-chess` branch.

- Fixed the room-join crash: the topic is now `crypto.hash('pearup:room:' + code)` instead of `discoveryKey()`, which only accepts a 32-byte key and aborted the Bare worker on every join.
- Command errors are shown in the app instead of killing the worker. The worker exits cleanly when Electron quits.
- The page security policy allows `stun:` / `turn:` so WebRTC ICE is not blocked.
- Two-player chess in a Games tab: both peers validate every move with chess.js (no host). Challenge, accept, resign, rematch.
- Room logic lives in `lib/room.mjs` so it can be tested in Node. `npm test` covers topic derivation, two-peer chat on a local HyperDHT testnet, chess rules and a full game over the swarm, and two real Bare workers.
- `npm run testnet` and a `--bootstrap` flag for offline / same-machine testing.
- README: setup for macOS and Windows, status checklists, and a manual test log (Sumeet, 2 Dec 2026) including a real-internet run over a phone hotspot and a US VPN.
- In-app About dialog and the native About panel, with the app version and the versions of Electron, Chromium, Node, Bare, Pear, Hyperswarm and chess.js. Author identity (Nostr npub, Primal profile, Lightning address, and the two QR codes) matches TVFrame.

## 0.1.0 — 17 Jul 2026

The original desktop prototype (chat, WebRTC calls, Blitz Quiz). Creating or joining a room crashed the P2P worker, so it never got past the join screen.
