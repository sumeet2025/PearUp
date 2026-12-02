# Changelog

## 0.3.1 — 2 Dec 2026

Fixes from the first two-PC retest of 0.3.0.

- **Participants and peer count stayed empty while chat still arrived.** Members are now tracked from their live, verified connection: a connection can no longer end up missing from the table (a reconnecting device replaces its old link instead of orphaning it; a connection that is turned away never removes someone else's; any greeted connection that is still talking re-registers itself). A newcomer who has not been admitted yet no longer enforces the member limit on other people.
- **Connection loss is visible.** A peer whose connection drops without a goodbye (lost internet, hotspot gone) is listed as "offline · reconnecting…" for 90 s instead of vanishing or lingering as online; the header says "N reconnecting…"; a silent connection is declared dead after 30 s. They are back automatically when the link returns.
- **Member limit counts online members only.** A device that left or dropped frees its slot, and the same device reconnecting never counts twice.
- **Chess** shows "opponent disconnected — waiting for them to reconnect…" instead of "Waiting for someone to join", moves are refused while the opponent is away (so the boards cannot drift apart), and the challenge list only offers online players.
- **Camera stayed in use after scanning a QR code** (Windows allows only one user of the camera), so the next video call failed with "Could not start video source". The scanner now lives in `renderer/scanner.js` and stops every camera track when a code is found, on Cancel/✕/Esc, on errors, and when it is closed while the camera is still starting. Starting a call also releases the scanner first and retries once if the camera is momentarily busy.
- **"Room is full" is shown once.** The duplicate toast and the stray "X left" / "lost connection" notices for a rejected join are gone.
- Tests: 63 (new: leave and rejoin with a new nickname, same device reconnecting, silent drop with chess, turned-away joiner, scanner camera release).

## 0.3.0 — 2 Dec 2026

Room security and rooms (`rooms-security` branch).

- **Private invites.** Creating a room generates 6 random BIP39 words (66 bits), or 12 words (128 bits, with the BIP39 checksum) for high security. They are shown in a numbered grid with copy buttons, as a `pearup://join/…` link, and as a QR code that can be saved as a PNG. Joining takes the words (any case; spaces, hyphens or commas), the link, a webcam **Scan QR**, or a QR image file. Typos get a clear error with the nearest word.
- **Slow key derivation.** The topic and the room secret are derived from the words with Argon2id (≈ 0.5 s, 256 MiB) and distinct hash namespaces, so offline guessing against the public topic is expensive.
- **Mutual proof of the room secret** on every connection (keyed MAC over the Noise handshake hash and the sender's public key). Nothing else is accepted before it verifies; failures are dropped.
- **Hardened message handling.** Strict schema validation for every message, a 64 KiB line cap, per-peer rate limiting, automatic disconnect and block for oversized, flooding or malformed peers, and guarded handlers so bad input can't crash the worker or the UI.
- **Block a device** by public key (local), with an unblock list that is saved per room.
- **Room names, member limits, several rooms.** The creator names the room and sets a member limit (cooperatively enforced; joiners see "room full"). Several rooms stay connected at once with unread counts; a saved-rooms list (name, last used) with Leave and Forget; rooms that were open reopen at start. The list is stored in the app data folder, encrypted with the OS keychain where available.
- Short human codes are only allowed when explicitly chosen, with a warning.
- Tests: 53 (invites, KDF, schema, auth, wrong secret, malformed and oversized messages, flooding, blocking, name and limit, room full, multiple rooms, saved rooms).
- README: Security and Rooms sections, with the entropy of each invite type and the limits of the design.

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
