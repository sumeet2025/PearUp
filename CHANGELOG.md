# Changelog

## Unreleased (0.5.0)

I replaced the fixed spam limits with **trust points** and made reports climb the invite tree. Details in the README under *Spam reports and trust points*.

- **Trust points.** Everyone starts with 100. A report stakes 5; if it is confirmed you get them back plus 5, if it is dismissed you lose them. Inviting someone who gets removed for spam costs 30 (refunded if the owner undoes the removal). Under 50 you can't invite, under 20 you are flagged for the owner and admins, under 5 you can't report. Points are worked out from the signed log, so every device gets the same numbers. You see your own points in the tree tab (*You have N trust points*) and your recent changes in your own card; the owner and admins see everyone's.
- **Reports go up one level at a time.** A report goes to the reported member's inviter first, with **Spam** / **Not spam**. After a *Not spam*, the reporter can **appeal** to the next inviter up, until it reaches the owner and admins. Appeals cost 10, then 20, then 30, and come back with the stake when the report is confirmed. When a higher level says *Spam*, every judge below who said *Not spam* loses 15. The owner and admins can step in at any level and their verdict is final; the owner can overturn an admin.
- **Votes from outside the branch.** Up to 5 members at the same depth as the current judge, from outside the reported member's branch, can vote to send a report up. Votes count by the voter's points; 3 full votes move it up a level for free. Members of the reported branch can't vote.
- **Removing someone for spam** also says *Spam* on the reports about them that you can decide, so the reporters get their points back.
- **Gone:** the automatic removal after 5 confirmed spammers, and the fixed 2-spammer and 3-false-report limits (and their settings). Every member can read the **Rules** tab: the settings and the points rules in words.
- **Privacy change:** the reporter now signs the report, because their points have to move on every device, so the reporter's identity is visible in the raw log (not in the app, except to the people who can read the report). The reported member, the message and the reason stay sealed, and the reported member still never sees the report.
- Record batches between devices are now split by size as well as by count, because a report with many readers is larger.
- Reports filed with 0.4.0 still show and can be dismissed or reopened as before, but they don't move points.
- **The owner is never scored.** In my first test the owner lost 30 points after removing a spammer the owner had invited. The room owner now never gains or loses points from any source (stake, appeal fee, overturned verdicts, inviting a spammer). The app shows the owner as *owner* with no number. Admins are scored as before.
- **Invited by owner.** Every member (not only admins) can see which members the owner invited directly: a small *Invited by owner* mark on their row and a line above the tree.
- **Report settings, set by the owner.** The Rules tab now has inputs for the report stake, confirmed bonus, appeal cost (first and step), overturned-judge penalty, penalty for inviting a spammer, the no-invites and flagged thresholds, least points to report, voters per level, votes needed to skip a level, most open reports per person and invites per member, with allowed ranges and a *Reset to defaults* button. Everyone else sees them read-only. A change is signed by the owner, recorded in the log (new `rules` record) and applies from that point on, so earlier points never change and every device agrees.
- **Appeal cost is now linear:** 10, then 20, then 30 (the first cost plus a step), instead of doubling. Both numbers are settings.
- **Everyone in a room needs this version.** 0.4.0 ignores the new records and would show different points and limits.

## 0.4.0 — 10 Dec 2026

I added **personal invites and an invite tree**, to keep spam out of rooms without a server. Details in the README under *Invite tree rooms*.

- **Joining with words or a link never opens a new room any more.** The words of a personal invite (and a `pearup://` link with its `?t=…` part deleted) derive a lookup point on the network. If nobody answered there, because the invite was already used or expired, or no member was online, joining used to fall through and open a new, empty room named after that lookup point (for example "Room f8cb1e88"). Now joining with words or a link only looks for someone who can let you in, for up to about 15 seconds: a member serving the invite, or a member of an old shared-words room with those words. While it looks, the join screen says *Looking for the room…*. If nobody does, you stay on the join screen and see *This invite was already used, has expired, or isn't valid. Ask for a new one.* The plain words are enough for an open personal invite; the `?t=…` part of the link is not needed. Opening a saved room from your list, creating a room, and opening an invite-tree room after an invite was accepted work as before.

  Change for old shared-words rooms: two people who both use **Join** with the same shared words, while nobody is already in that room, no longer start the room together. They see the same error. Someone who is already in the room lets the next person in, and reopening the room from your saved list still works.

- **`npm run multi`.** Starts several PearUp windows from one terminal (`npm run multi -- Admin User2 User3` or `npm run multi -- 4`), each with its own profile under `./.instances/`, with the window name in the title and in coloured log lines. Ctrl+C closes them all. For testing rooms with several people on one computer.
- **Group links.** The owner and admins can make a link that many people can use, with a use limit (5, 10, 25, 50 or none) and a validity of 1, 7 or 30 days, from **Invite → Group link**. Everyone who joins goes under the person who made it, the log says which link each used, and uses are counted from the signed log so every device agrees. The limit, expiry and a revoke (creator, owner or any admin, from the Invites tab, which shows N / limit and who joined) give the same *already used, expired, or isn't valid* message. A group link signed by anyone who isn't the owner or an admin is ignored on every device. Personal invites stay single use. Details in the README under *Invite tree rooms*.
- **Max members when creating a room** now offers 5, 10, 25, 50 and No limit, the same choices as group links (it used to be 2, 4, 8, 16, 32). No limit is stored as 64, the most a room can hold, and such rooms no longer show a limit in the header or the saved list. Older rooms with other limits keep them.
- **Optional name for group links.** In **Invite → Group link** there is a **Name (optional)** field, up to 40 characters (for example "Family"). The name is cleaned (one line, no control or invisible characters) and is part of the signed group link record, so every device shows the same name. It appears in the invite dialog, the Invites list, the log (*joined via group link 'Family'*) and the tree inspector. Unnamed links behave as before. Older builds do not know this field, so they ignore a named group link until they are updated.
- **Room limit hint.** If a group link allows more people than the room still has room for, the group link part of the dialog says that the room's member limit always wins.
- **QR code for invite links with a ticket.** The QR handler only accepted a link made of words, so a personal invite link (`pearup://join/…?t=…`) got no QR code at all. It now accepts the ticket and draws the denser code larger. Scanning a code fills the join field with the whole link (up to 2400 characters; it used to cut at 600).
- **Personal invites.** New rooms (the default room type) have a hidden 256-bit room key that only moves over encrypted, authenticated connections. Any member with invite rights creates their own one-time invite: 6 BIP39 words (12 as an option), a QR code, and a `pearup://` link with a signed ticket. The inviter signs a note in the room (word fingerprint, inviter, expiry, single use). The joiner finds any online member holding the note, proves the words with the Argon2id + keyed-MAC challenge, signs a join record, and gets the room key. The invite is then used up for everyone. Wrong guesses are limited: 3 per connection key, and 10 in 10 minutes stops a device from answering invite lookups for 10 minutes.
- **Who-invited-whom tree.** A signed, replicated log (genesis, invites, joins, roles, removals, reports, settings) that every member checks on their own, in any order, without the owner. A join must be signed by the joiner's identity and by a key that only the invite words produce, so nobody can file a join under someone else's invite.
- **🌳 Invite tree tab**, laid out in sub-tabs: **Tree** (a compact who-invited-whom list on the left, an inspector for the selected person on the right), **Invites (n open)**, **Reports** (only when there are some), **Rules ⚙** (owner) and **Log**. Invites are made with the **Invite** button at the top (see below). Rows have no buttons; click a person to see their trust numbers against the room's actual rules and the actions you may use. Safe actions (Make admin, Stop invites, Flag) are separate from the red ones (Remove, Remove branch (n), with the exact count and the branch highlighted on hover). Healthy branches stay quiet: badges show only open reports (amber) and confirmed spammers (red). Used invites are hidden behind *Show used*. On a narrow window the inspector moves below the tree.
- **Admins and branch removal.** The owner appoints admins. The owner and admins can remove anyone below them, alone or with their whole branch, keeping chosen people. Inviters can remove only people in their own branch, never upward and never admins. Every removal is signed and logged, and the owner can undo any of them. After a removal the room key changes silently; removed members never get the new key, and a member who was away picks it up from anyone still on the old key.
- **Invite rights.** A per-member invite limit (default 10), and the owner or an admin can stop someone from inviting without removing them.
- **Spam reports.** Any member can report a member or a chat message (🚩). Reports are signed and replicated. The owner, admins and the reported member's inviter chain get an alert. The owner and admins see a moderation list (remove for spam, remove branch, not spam) and counters: reports received, confirmed and removed per member, confirmed spammers per inviter, and per-branch totals. A spammer is confirmed when the owner, an admin or their inviter removes them for spam.
- **Report privacy.** Spam reports are sealed: the replicated log holds an opaque record signed by a throwaway key, and the reporter, the reported member, the excerpt and the reason are encrypted to each judge (the owner, the admins and the reported member's inviter chain) and to the reporter, with a reporter signature inside. The reported member and everyone who doesn't judge it can't read it: no name, no entry in the log, no toast. Only the reporter sees a short "Reported as spam" confirmation; judges get a badge on the 🌳 tab (and on the Reports sub-tab), not a popup. Which members a spam removal confirms is now written into the removal itself (the remover names those with an open report), so every device agrees without having to read the reports.
- **No presence pop-ups.** "X is here", "X is back", "X lost connection" and "X left" are gone: the participants list already shows who's in the room. Fixed a bug where adding a tree record (creating an invite or filing a report) cleared the roster snapshot, so every device thought everyone had just arrived and toasted "are here". At most three other toasts show at once, they stack without overlapping, and a repeated message replaces the old one.
- **Inviters judge reports in their branch.** The people above a reported member (up to the first admin or the owner) can remove them for spam or mark the report *Not spam*, right next to that member in the tree. An inviter's decision is signed and logged under their name and shown in the counters. The owner and admins are alerted to it and can agree or reopen it. A reopened report is locked, so only the owner or an admin can close it. An inviter's *Not spam* only counts as a false report for the reporter once the owner or an admin agrees.
- **Already a member?** Using another invite when you're already in the room lets you back in without changing the tree or using up the invite, and both sides are told.
- **Each member only sees their own branch** in the tree tab (themselves and the people they invited, plus *Invited by …*). The owner and admins still see the whole tree, the counters and the log. The signed log is still on every device; this is only what the app shows. You can still report anyone from the participants list or chat.
- **Games only in the Games tab.** The sidebar no longer has a Games section (Play chess, Start Blitz Quiz). The Games tab has them: **Chess** with **Play chess** (pick the opponent), and **Blitz Quiz** with **Start Blitz Quiz**. A quiz started by anyone opens the quiz view.
- **One place to invite.** There were three (the Invite button, the room name, and a ＋ New Invite menu in the tree tab), which was confusing. Now the **Invite** button at the top is the only one. It opens a dialog: **Personal invite** (validity, 6 or 12 words) or, for the owner and admins, **Group link** (use limit, validity, 6 or 12 words), then the words, QR code and link, with **Make another**. The tree tab's menu is gone; its Invites list (uses, who joined, Show, Cancel, Revoke) stays and says *Use Invite at the top to make one* when it's empty. The room name opens the invite tree and no longer makes invites (the full Room details view comes with the redesign). The invite dialog never shows a used invite or the leftover shared-words link. A personal-invite link that no one accepts no longer opens a new empty room from those words; the joiner is told to ask for a new one. Shared-words rooms that have not been upgraded still use the room's words, which join the same room.
- **Automatic rules**, set and signed by the owner: an inviter whose invitees include 2 confirmed spammers loses invite rights, at 5 the inviter is removed, and a member with 3 reports dismissed as not spam can't report any more. Every automatic action follows from the tree alone, so all members agree; it shows in the tree and the log, and the owner can undo it.
- **Upgrade for old rooms.** The owner of a shared-words room can move it to personal invites once (🌳 *Upgrade to personal invites*). Current members are added to the tree under the owner and move over automatically. Old shared-words rooms keep working as before if you don't upgrade.
- Saved rooms remember tree rooms (key, key number, previous keys and records).
- Fixed: the "too many wrong guesses" notice could be swallowed by the one-per-second security notice throttle.
- Tests (170 in total) for signatures, tree checks, removal permissions, single use and expiry, the key change leaving out the removed branch, joins through several members, the line topology from 0.3.7, catching up after being away, report checks, alerts, counters, the automatic thresholds, false reports, undo, wrong-guess limits, tickets, saved tree rooms the upgrade, branch-only tree views, a personal-invite link that no one accepts, sealed reports (the reported member and unrelated members can learn nothing, judges can, the reporter alone gets a confirmation, also under Bare), and that creating an invite or filing a report does not retrigger presence or reconnect anyone.

Everyone in a room needs 0.4.0: 0.3.x can't join a tree room or follow an upgrade. Newcomer probation is not built.

## 0.3.7 — 3 Dec 2026

Owner, ban and kick-and-rotate fixes found while testing 0.3.6 from a Windows host (on a VPN) with members on a Mac.

- **Owner rights on a saved room.** When I reopened a saved room, I only got my owner rights back if the saved entry said "owner". If the entry had my own owner key saved but the owner flag was off, I was treated as a normal member: no owner badge on my name, no 🔨 ban and no 🔑 Kick & rotate words, only the ⛔ local block. Now, if the saved owner key is this device's identity, I am the owner again, whichever way the room is opened.
- **Owner badge and ban for members I am not directly connected to.** A member's device identity was only learned from a direct connection. With a VPN or a patchy network, two members can be linked only through a third one, and then neither could see the other's identity: the host had no 🔨 for that member (it could not be identified), and the member did not see the owner's badge. Each member now adds a signed statement "this member id is this device" to its own roster report, which is passed on from member to member. It is checked against the room and the member id, and it is only used for the owner badge and for owner actions such as ban. It is never used to drop or refuse traffic, and a direct connection always wins over it. The owner also sees the owner badge on its own name now.
- **Kick and rotate no longer brings back a banned member.** The rotation notice was sent to every connection, including a banned member that was still connected (for example one reached only through another member), and a banned member that got it moved to the new words with everyone else. The owner now skips banned connections when sending the notice, a member that finds itself on the ban list (current or carried in the notice) does not follow it and leaves, and a device that opens a room with a saved ban list that bans it leaves straight away. The ⛔ / 🔨 buttons now also show for members known only through gossip.

Known limit: if this device's identity itself changed (for example the saved identity could not be read and a new profile was started), the saved owner key belongs to the old identity, and ownership cannot be recovered. In that case create a new room.

## 0.3.6 — 3 Dec 2026

The app is now named **PearUp** everywhere: the package, the window title, and the installers (`PearUp-Setup-…exe`, `PearUp-…AppImage`, `PearUp-….dmg`).

- **Data folder.** Saved rooms, the device identity and bans now live in the PearUp profile (Windows `%APPDATA%\PearUp`, macOS `~/Library/Application Support/PearUp`, Linux `~/.config/PearUp`). On first launch, if that folder has no rooms or identity and a **PearTalk** folder does, I copy the old folder across and leave it in place as a backup. `npm run start:2` / `--storage` profiles are not moved.
- **safeStorage.** On Windows the encryption key is in the copied `Local State` file, so the rooms stay readable. On macOS and Linux the key is in the OS keychain under the app name (`PearTalk Safe Storage` / libsecret `application=PearTalk`). After the copy, I start a short helper under the old name, decrypt `rooms.json` and `identity.json`, and write them again under PearUp. If that fails, the files are left unchanged.
- Tests cover the copy (including skipping instance locks and leaving the old folder), refusing to overwrite a PearUp profile that already has data, and the re-encrypt path when the current key cannot read a PUENC1 file.


## 0.3.5 — 3 Dec 2026

The first tag-triggered Release run failed because electron-builder tried to publish on its own (no `GH_TOKEN`). The `dist*` scripts and the workflows now pass `--publish never`; the workflow still attaches the installers to the GitHub Release.

I fixed opening a saved room on a single window that showed "Could not load your saved device identity… (timed out waiting for the saved identity)".

- **Cause.** In 0.3.3 I made the identity file load async so it could use Electron 45's `decryptStringAsync`, but the main process still took `.seed` from the Promise instead of awaiting it. The worker never received the saved seed, waited 8 seconds, and fell back to a temporary identity. This was not a second window or an office network; it happened on a normal `npm start` when opening an existing room.
- **Fix.** The saved identity is now awaited and sent to the worker before a room opens. There is no short timeout that mints a temporary key. If a saved file cannot be read, it is left unchanged — I never write a new identity over it. Encryption still prefers the async safeStorage APIs, and falls back to the deprecated sync methods if async is missing, throws, or hangs.
- Tests for a slow async codec, a hanging decrypt with sync fallback, a failed read that leaves the file in place, and a late identity arriving before the room opens.


## 0.3.4 — 3 Dec 2026

Stops two app windows from sharing one profile (the "Access is denied" cache errors and the "temporary identity" toast).

- **One window per profile.** PearUp now takes a single-instance lock on the profile folder (`userData`, or `--storage`). A second `npm start` (or a second launch of the installed app) focuses the window that is already open and shows: "PearUp is already running with this profile. To run another copy, use npm run start:2 (or start:3, start:4)." `npm run start:2` / `start:3` / `start:4` still work, because each uses its own folder and therefore its own lock. This was not caused by an office network; it happened because `npm start 2` used to start a second window on the same folder.
- **`npm start 2` just works.** A bare digit 1–9 (what `npm start 2` passes through to Electron) is treated as `--storage ./.instances/2`.
- **Clearer identity-load message.** If the saved device identity cannot be read, the toast now explains that this window is using a temporary identity (so blocks and bans may not stick) and how to start a second copy properly.
- Tests for the CLI shorthand, the already-running wording, and the identity-fallback toast.

## 0.3.3 — 3 Dec 2026

**Downloadable releases.** Windows, Linux and Mac installers are built by GitHub Actions and published on the repository's Releases page, so people can try PearUp without Node or git.

- **electron-builder** packages the app (`npm run dist:win`, `dist:linux`, `dist:mac`; config in `electron-builder.js`): Windows NSIS installer (x64), Linux AppImage and `.deb` (x64), Mac `.dmg` and `.zip` for Apple Silicon (arm64) and Intel (x64). **All unsigned**: no Windows certificate, no Apple Developer ID, no notarization. The Mac app is only ad-hoc signed (`scripts/after-pack.cjs`), which Apple Silicon needs to run it.
- **No `app.asar`.** The Bare worker runs as a separate process, so `workers/`, `lib/`, `renderer/` and `node_modules` (with the sodium, udx and Bare prebuilds) are shipped as plain files. Prebuilds for other operating systems are left out.
- **Workflows.** `.github/workflows/build.yml` runs the tests and builds all three platforms on every pull request without publishing, then starts the packaged app and waits for the Bare worker to come up (`scripts/smoke.mjs`, `PEARTALK_SMOKE=1`). `.github/workflows/release.yml` runs when a `v*` tag is pushed (or by hand) and attaches the installers to a GitHub Release, using the matching section of this changelog as the notes. The tag must equal the `package.json` version.
- README: a **Download** section with the first-run steps for Windows SmartScreen, Mac Gatekeeper and the Linux AppImage.
- `npm audit` stays at 0: `tar` and `minimatch` are pinned to patched versions through `overrides` for the build tooling.

### Electron upgrade (also in 0.3.3)

Clear the two high-severity `npm audit` warnings that appeared on every install (Electron and its `extract-zip` installer).

- **Upgrade Electron 37.10.3 → 45.6.0.** That is the current stable and the version `npm audit` recommended. It no longer depends on the vulnerable `extract-zip` package (`@electron-internal/extract-zip` instead). `npm audit` is clean — there is no need to run `npm audit fix --force`, which rewrote `package.json` and the lockfile and blocked branch switches.
- **safeStorage.** Electron 45 deprecates the synchronous OSCrypt methods and 46 removes them. Saved rooms and the device identity now use the async APIs (`encryptStringAsync` / `decryptStringAsync`). Existing encrypted files still decrypt. The saved-rooms and identity-store helpers await the codec, so a plain (sync) codec still works in tests.
- No other Electron 38–45 breaking changes apply: `contextIsolation` is already on, the preload already uses `contextBridge`, `sandbox` is already `false` (so the sandboxed-preload Node shim removal does not affect us), `window.open` is already denied, and the permission handler already allows `media` and `display-capture`.
- README: do not run `npm audit fix --force`. Node 22.21+ or 24 LTS is recommended (it silences EBADENGINE notices from `bare-module-lexer` and `bare-type-stripper`); the app still runs on earlier Node 22, such as 22.13. `engines` is set to `>=22` and is not strict.

## 0.3.2 — 2 Dec 2026

Blocks that stick, and owner bans (from the three-person test: a blocked person came back by leaving and rejoining).

- **Why the block did not stick.** The block was tied to a connection key that Hyperswarm changes every time a room is opened, so a rejoining person looked like a new device. Every app profile now has a **persistent device identity** (Ed25519, `identity.json`, OS-keychain encrypted where available) that is proven in the handshake by signing that connection's Noise handshake hash. **Blocks are keyed by this identity**, so they survive rejoin, a new nickname and an app restart (they are saved with the room).
- **Owner bans.** The room creator's identity is the owner key, shared in the handshake and pinned by each member. The owner can ban a device (🔨 in the participants list) and **unban** it (owner panel). The ban list is **signed by the owner**, numbered, bound to the room, passed on between members, saved with the room and applied on every connection, so every member refuses a banned identity's handshake, chat, calls and games, even when the owner is offline. Members ignore ban lists, "removed" notices and key changes that are not signed by the pinned owner. The banned person sees **Removed by owner**.
- **Kick and rotate.** The owner can generate new room words and send them, signed, over the authenticated connections to everyone still connected (banned devices are not), who move to the new room automatically with their blocks and the ban list. The README says plainly that this is the only full guarantee without a server, since a person can discard their identity.
- **Clear labels for the two options.** ⛔ *Block on this device only* (anyone) and 🔨 *Ban from room* (owner only), with confirmations that explain the difference.
- **Hello first.** A connection must complete the identity step before anything else is accepted; claiming another device's identity or skipping the step cuts the connection off.
- Not built: owner-appointed moderators.
- Tests: 72 (new: block persists across rejoin with a new name and an app restart, owner ban enforced by other members including with the owner offline, unban, forged ban lists / "removed" notices / key changes ignored, saved ban list applied without the owner, rotation moves members and leaves the banned identity behind, identity impersonation and skipped-hello refused, saved owner key and bans, identity file).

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
