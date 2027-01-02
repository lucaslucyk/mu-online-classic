# Multiplayer server (gateway)

The solo build runs the GameServer inside the browser (a Web Worker). The
multiplayer build runs one shared GameServer for 4-20 players on a small
machine (for example a Raspberry Pi 4B) and lets browsers connect to it. The
solo mode is unchanged: `web/` served statically (GitHub Pages, `web/serve.cjs`,
the desktop app) still uses the in-browser server.

To run it with Docker Compose (Raspberry Pi or any Linux box, optional
Cloudflare Tunnel), follow [DOCKER.md](DOCKER.md); this page explains the
gateway itself and the setup without Docker (systemd).

## Architecture

```
browser (web/index.html + app.js + shell_login.wasm)
   │  HTTPS: static files, /account.html or /login.html, /api/*
   │  WSS /ws: raw MU protocol bytes (C1/C2/C3/C4 frames), binary messages
   ▼
Cloudflare (Access, cache) ── Cloudflare Tunnel ── cloudflared on the Pi
   ▼
gateway/server.cjs (one Node process, dependency: ws)
   ├─ HTTP: serves web/, injects window.MU_GATEWAY into index.html
   ├─ login: Cloudflare Access token (MU_SAVE_DIR/identities/: email -> account)
   │    or, without Access: scrypt hashes in MU_SAVE_DIR/auth/, in-memory sessions
   ├─ WebSocket: one socket = one GameServer player index
   └─ gateway/dist/muserver-node.wasm (the GameServer, SOLO_MULTIPLAYER=1)
        ├─ /Data  -> MU_DATA_DIR  (read only)
        ├─ /saves -> MU_SAVE_DIR  (characters, accounts, warehouse)
        └─ /logs  -> MU_LOG_DIR   (GameServer logs, one file per day)
```

- **Client.** When `index.html` is served by the gateway it starts with
  `window.MU_GATEWAY = {ws, difficulty, account}`. `app.js` then skips the server
  worker and installs a WebSocket transport behind the same `window.soloBridge`
  the client wasm already calls. The client is not rebuilt. Without `MU_GATEWAY`,
  `app.js` behaves exactly as before.
- **Login.** The browser client always sends account `solo`/`solo`. The real
  identity comes from the gateway: the Cloudflare Access email mapped to a game
  account ([Cloudflare Access mode](#cloudflare-access-mode)) or, without
  Access, the gateway's own password login (`/login.html`). The gateway binds
  that account to the player index (`SoloServer_SetSessionAccount`) before it
  forwards any frame, and the GameServer ignores the account in the packet.
- **One session per account.** A new socket for an account ends the previous one
  first (its character is saved synchronously). The old tab shows "This account
  is now playing in another window" and does not reconnect (the client's
  auto-reconnect fails locally) until the page is reloaded. The same applies to
  the other final close codes: logged out (4000), server full (4002), protocol
  error (4008) and packet flood (4009).
- **Framing.** The gateway re-frames each WebSocket message by the MU header
  lengths and passes one frame at a time to the GameServer. An unknown header,
  a frame above 2047 bytes, a frame the GameServer rejects, a text message or a
  packet flood (more than 200 frames/s sustained) closes that socket only.
- **Ticks.** `SoloServer_Tick` runs every 50 ms with the real elapsed time, split
  into steps of at most 50 ms. After a stall the missed time is replayed (up to
  1 s, the rest is dropped and logged), so game timers do not drift.
- **Saves.** Characters are saved by the GameServer on its own schedule, when a
  player disconnects, and for everyone on `SIGINT`/`SIGTERM`: shutdown ends each
  session the normal way (open trades are cancelled, then the character is
  saved), with `SoloServer_SaveAll` as a fallback; frames that arrive after that
  are ignored. A crash logs the error and exits with code 1 so systemd restarts
  the process. It attempts a last save only when the error came from the
  gateway's own JavaScript: after a fault inside the wasm (trap, abort) the
  interrupted handler may have left half-applied state, so the last autosave and
  disconnect saves are kept instead.

The module contract (mounts, exported functions, save files, `GameMaster.txt`)
is in [gateway/SERVER.md](../gateway/SERVER.md).

## Build the server module

Only needed after changing `src/server`. Needs Emscripten, CMake and Ninja on a
development machine; the Pi only runs the result. Without Emscripten, Docker can
build it ([DOCKER.md](DOCKER.md#6-the-gameserver-module-and-gatewaydist)).

```sh
source ~/emsdk/emsdk_env.sh
gateway/build-server.sh            # -> gateway/dist/muserver-node.{js,wasm}
```

This does not touch `web/muserver.*` (the solo build).

## Run locally

```sh
cd gateway
npm ci                             # installs ws
npm start                          # http://localhost:8080/
```

`web/shell_login.data` must be the real 220 MB file, not a Git LFS pointer
(`git lfs pull` or `node web/fetch-assets.cjs`). Open the page, log in with any
new account name and password (it is registered on first login), and pick any
server in the list: every entry goes to the same world. Locally the
`MU_ACCESS_*` variables stay unset, so this is password mode.

Tests (unit, client bridge, end to end with two players and a restart, plus the
GameServer and solo regression tests):

```sh
cd gateway && npm test
```

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | HTTP/WebSocket port (`0` = random, printed at startup) |
| `HOST` | `0.0.0.0` | Bind address. Use `127.0.0.1` when only cloudflared connects |
| `MU_DATA_DIR` | `src/server/Data` | GameServer data, read only |
| `MU_SAVE_DIR` | `gateway/saves` | Saves and gateway accounts (gitignored default) |
| `MU_LOG_DIR` | `gateway/logs` | GameServer logs |
| `MU_DIFFICULTY` | `0` | 0 Easy, 1 Medium, 2 Hard, 3-5 FUN variants. Fixed for the process. The page's realm badge and Info card show it |
| `MU_EXP_RATE` | `0` | Experience rate (normal and Blood Castle / Devil Square) replacing the realm's (Easy 300, Medium 100, Hard 30); drops, monsters and resets stay the realm's. `0`: the realm's rate. Fixed for the process. The page's realm badge and Info card show it |
| `MU_ACCESS_TEAM_DOMAIN` | empty | Cloudflare Access team domain, for example `team.cloudflareaccess.com` (an `https://` host, nothing else). Together with `MU_ACCESS_AUD` it turns on [Cloudflare Access mode](#cloudflare-access-mode). Only one of the two set, or a bad value, stops the gateway at startup |
| `MU_ACCESS_AUD` | empty | Application Audience (AUD) tag of the Access application (64 hex characters) |
| `MU_ALLOW_REGISTER` | `true` | Password mode only: the first login of an unknown account registers it |
| `MU_MAX_PLAYERS` | `20` | Simultaneous players; more sockets get HTTP 503 |
| `TZ` | `UTC` | Time zone (IANA name, for example `America/Argentina/Buenos_Aires`) of the GameServer clock: the event schedules in `Data/Event` (Happy Hour, Blood Castle, Devil Square, invasions) and the log day files follow it. `compose.yaml` sets it from `MU_TIMEZONE` in `.env`. Gateway log lines stay in UTC |
| `MU_LOG_DAYS` | `14` | GameServer log files older than this many days are deleted (at startup and daily) |
| `MU_TRUST_PROXY` | `false` | Use `CF-Connecting-IP`/`X-Forwarded-For` as the client IP (rate limits, logs) and accept `X-Forwarded-Host` in the origin check. Set it only when every request comes through cloudflared |
| `MU_ASSET_BASE_URL` | empty | `https://` base URL of a copy of `web/shell_login.data` at `<url>/assets/<sha256>/shell_login.data` (published by `.github/workflows/pages.yml`). Browsers download the 220 MB pack from there and fall back to this server when it fails. Empty: everything comes from this server. Anything but an `https://` URL stops the gateway at startup. See [DOCKER.md](DOCKER.md#client-asset-on-github-pages) |

Gateway output (including filtered GameServer lines) goes to stdout/journald.
`GET /healthz` answers 200 `{"ok":true}` while the GameServer module is alive and
ticking, 503 otherwise (no login needed, nothing else disclosed).

## Cloudflare Access mode

With `MU_ACCESS_TEAM_DOMAIN` and `MU_ACCESS_AUD` set, Cloudflare Access is the
only login; players no longer log in twice (Access, then a game password).

- **Every request is checked.** Each HTTP request and the WebSocket upgrade must
  carry a valid Access application token: the `Cf-Access-Jwt-Assertion` header
  that Cloudflare adds (preferred) or the `CF_Authorization` cookie. The gateway
  checks the RS256 signature against the keys at
  `https://<team domain>/cdn-cgi/access/certs` (cached; fetched again for an
  unknown key id, at most every 30 s, and hourly in the background), that `aud`
  contains `MU_ACCESS_AUD`, that `iss` is `https://<team domain>`, `exp`/`nbf`
  (60 s clock skew) and that there is an `email`. No token: 401; an invalid one:
  403; no signing keys fetched within the last 24 hours: 503 (fail closed). A
  request that bypasses Cloudflare (for example straight to the port) therefore
  gets nothing. Static files, the 220 MB pack included, need the token too.
  Only `/healthz` is open (the Docker health check calls it without a token).
- **First visit.** The gateway maps the email (ASCII letters lowercased) to one game account.
  Without a mapping, `/` redirects to `/account.html`, where the player picks
  an account name (same rules as below). The name must be unused: no
  `account_<name>.dat`, no `auth/<name>.json`, no `GameMaster.txt` entry and
  no other email linked to it.
  Existing accounts cannot be taken from that page, so nobody can claim
  someone else's characters. The choice is final from the page.
- **Existing accounts** are linked by the admin, as the service user with the
  service's `MU_SAVE_DIR`:

  ```sh
  sudo -u mu env MU_SAVE_DIR=/srv/mu/saves /usr/bin/node /opt/mu-online-classic/gateway/server.cjs --link-identity alice@example.com alice
  ```

  It works for accounts with game data and for new names, refuses an account
  linked to another email, and moves an email that was linked elsewhere (its
  old account is freed). A claim left without its email file (an interrupted
  first visit) does not count as linked and is replaced. It takes effect at once, no restart. To undo a link,
  delete the two files below while the gateway runs or not.
- **Adding a player** = adding the email to the Access application's policy.
  Removing it from the policy only stops new Access logins: existing Access
  sessions keep working until they expire (the application's session duration),
  and the gateway accepts their tokens until their `exp`. To lock a player out
  at once, also revoke their sessions in Zero Trust (Access > Applications >
  the application > **Revoke existing tokens**, or the user's sessions under
  My Team > Users > **Revoke**). The mapping stays, so re-adding the email
  gives back the same account.
- **Logout:** `/api/logout` redirects to `/cdn-cgi/access/logout` (Cloudflare
  ends the Access session there). A same-origin `POST` also ends the account's
  game session at once.
- **Off in this mode:** `/login.html` redirects to `/`; `/api/login` (and so
  registration) answers 404; there is no gateway session cookie.
  `/api/session` answers `{account, email}`. `MU_ALLOW_REGISTER` and
  `--set-password` only apply to password mode; existing `auth/*.json` files
  are kept (switching the variables off brings password mode back).
- **Files:** `MU_SAVE_DIR/identities/email-<sha256 of the email>.json`
  (`{email, account, created}`) and `identities/account-<account>.json` (the
  account's claim, created atomically so two players cannot take one name).
  The log names accounts, never emails.
- One WebSocket session per account still applies.

## Accounts and game masters

- Account names: 1-10 characters of `A-Z a-z 0-9 _`, case-insensitive (stored
  lowercase), in both modes.
- The rest of this list up to the sessions applies to password mode only
  (`MU_ACCESS_*` unset). Passwords: 6-128 characters, stored as scrypt hashes
  in `MU_SAVE_DIR/auth/<account>.json`.
- Login limits (IPv6 clients count per /64). Every attempt is counted before
  the password is checked, so parallel requests cannot get past them:
  - failures: 5 per account and IP, and 10 per IP, in 15 minutes; a backstop of
    100 failures per account per hour from all IPs together. A stranger's
    failures therefore do not lock the owner out;
  - 30 attempts per IP per minute, successful ones included;
  - one login at a time per IP and per account (others get HTTP 429);
  - at most 2 password hashes run at once and 16 wait; beyond that the gateway
    answers HTTP 503 with `Retry-After` (scrypt shares the libuv threadpool
    with file serving);
  - registrations: 5 per IP per hour.
- To close registration, set `MU_ALLOW_REGISTER=false` after everybody has an
  account. To create an account or reset a password with registration closed,
  run the gateway with `--set-password` as the service user and with the same
  `MU_SAVE_DIR` as the service. It reads the password from the terminal (twice,
  not echoed) or one line from stdin:

  ```sh
  sudo -u mu env MU_SAVE_DIR=/srv/mu/saves /usr/bin/node /opt/mu-online-classic/gateway/server.cjs --set-password alice
  ```

  The characters are kept (they belong to the account name). Sessions already
  open for the account stay valid until the gateway restarts, so restart it
  (`sudo systemctl restart mu-gateway`) when the reset is because of a leaked
  password. Never reset a password by deleting `auth/<account>.json`: with
  registration on, whoever logs in first with that name would own it.
- Sessions live in memory (7 days): a restart logs everybody out.
- Game masters: `MU_SAVE_DIR/GameMaster.txt`, using the lowercase gateway account
  name. The format is in [gateway/SERVER.md](../gateway/SERVER.md#gamemastertxt).
  A malformed file stops the server at startup.

## Backups

Everything worth keeping is in `MU_SAVE_DIR`: `account_*.dat`, `char_*.dat`,
`warehouse_*.dat`, `guilds.dat`, `item_serial.dat`, `GameMaster.txt`, `auth/` and
`identities/`. Each file is
replaced atomically (temp file + rename), so a copy taken while the server runs
contains no half-written file, but files can be from slightly different moments.
For a consistent snapshot stop the service first:

```sh
sudo systemctl stop mu-gateway
tar czf ~/mu-saves-$(date +%F).tar.gz -C /srv/mu saves
sudo systemctl start mu-gateway
```

Never run two gateways on the same `MU_SAVE_DIR`. `MU_LOG_DIR` holds one file
per log type per day. Each daily file stops growing at 8 MB (a chat flood cannot
fill the disk; later lines of that day only go to journald), and the gateway
deletes days older than `MU_LOG_DAYS` (14) at startup and once a day. The worst
case is about 7 types x 8 MB x 15 days, under 1 GB.

## Raspberry Pi 4B

With Docker, see [DOCKER.md](DOCKER.md) instead; the notes below are for a
plain Node + systemd install.

- Raspberry Pi OS 64-bit. Node 20 or newer is required; the Debian package is
  older. Install a system-wide Node from NodeSource: it lands in
  `/usr/bin/node`, which the example unit uses. No native build is needed: the
  GameServer is wasm. With nvm (or any Node under `/home`) the unit cannot work
  as shipped: `ExecStart=/usr/bin/node` points at another (or no) Node, and
  `ProtectHome=true` hides `~/.nvm` from the service. Copy that Node outside
  `/home` (for example `sudo cp "$(nvm which 20)" /usr/local/bin/node`), set
  `ExecStart=/usr/local/bin/node ...` and keep `ProtectHome=true`. Check with
  `sudo -u mu /usr/local/bin/node --version`.
- Copy the repository (or clone it and fetch `web/shell_login.data`), then run
  `npm ci --omit=dev` in `gateway/`. `gateway/dist/` comes prebuilt.
- Put `MU_SAVE_DIR` on an ext4 USB SSD rather than the SD card: saves are
  synchronous writes on the game thread. Avoid exFAT/NTFS (no atomic rename
  guarantees). There is no fsync of game saves; keep backups.
- The gateway does not compress responses. The first visit of each player
  downloads about 225 MB from the Pi (the service worker caches it afterwards),
  so a Cloudflare cache in front matters (see below).
- Example unit: [gateway/mu-gateway.service](../gateway/mu-gateway.service).

```sh
sudo useradd --system --home /srv/mu --shell /usr/sbin/nologin mu
sudo mkdir -p /srv/mu/saves /srv/mu/logs && sudo chown -R mu: /srv/mu
sudo cp gateway/mu-gateway.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now mu-gateway
journalctl -u mu-gateway -f
```

`systemctl stop` sends `SIGTERM`: the gateway saves every character, closes
the sockets and exits with code 0. A crash exits with code 1 and
`Restart=on-failure` starts it again.

## Cloudflare Tunnel and Access

- Run `cloudflared` on the Pi with an ingress rule to `http://127.0.0.1:8080`,
  start the gateway with `HOST=127.0.0.1 MU_TRUST_PROXY=1`. Tunnels carry
  WebSockets without extra settings. Keep the original `Host` header (do not set
  `httpHostHeader`), because the WebSocket origin check compares `Origin` with
  `Host`.
- The session cookie gets the `Secure` flag when the request arrived over HTTPS
  (`X-Forwarded-Proto: https`).
- Cloudflare Access sits in front of the whole hostname (WebSockets and the
  `/ws` upgrade carry the Access cookie because they are same-origin). With
  `MU_ACCESS_TEAM_DOMAIN`/`MU_ACCESS_AUD` set it is the only login
  ([Cloudflare Access mode](#cloudflare-access-mode)); without them the gateway
  password login applies on top of it.
- Caching: the gateway sends `ETag`/`Last-Modified` on every file, and
  `Cache-Control: public, max-age=604800` only on URLs whose `?v=`/`?t=` equals
  the current version (`CACHE_VERSION` in `web/sw.js`, bumped on every deploy).
  Any other query string gets `no-cache`, so it never becomes a long-lived copy.
  Cloudflare does not cache `.data` (and some other extensions) by default: add
  a Cache Rule for the hostname, for example `URI Path ends with ".data" or
  ".wasm"` -> Eligible for cache, respect origin TTL. Never cache `/`,
  `/index.html`, `/login.html`, `/account.html` or `/api/*` (they are sent with
  `no-store`).
- With `MU_ASSET_BASE_URL` set, the 220 MB pack comes from that site (GitHub
  Pages) and the `.data` part of the Cache Rule only serves the fallback path
  ([DOCKER.md](DOCKER.md#client-asset-on-github-pages)).
- The `.data` and `.wasm` files (the 220 MB pack among them) are only sent to
  logged-in players (HTTP 401 otherwise), so strangers cannot pull them from the
  Pi in a loop. The game page and the service worker fetch them same-origin,
  with the session cookie (password mode) or the Access token. A copy that Cloudflare already cached is served to
  anyone, which costs the Pi nothing.
- Terms of service: check Cloudflare's current CDN terms before relying on it to
  deliver the 220 MB pack. They restrict serving a disproportionate amount of
  large non-HTML content through the CDN on the self-serve plans. For a few
  friends this is usually unremarkable; for a public server, host
  `shell_login.data` on object storage meant for it (for example R2).

## Reusing a hostname that served the solo build

If the gateway's hostname once served the solo PWA (`web/` as static files), a
returning browser still runs that older service worker for its first visit: it
may show the cached solo page (local saves, no `MU_GATEWAY`) once, until the new
`sw.js` activates and deletes the old cache; the next navigation is correct.
Use a fresh hostname for the gateway, or ask such players to reload once (or to
clear the site data). The gateway does not send `Clear-Site-Data` on the login
redirect: sessions are in memory, so after every gateway restart each returning
player arrives logged out, and clearing the cache then would make all of them
download the 220 MB pack from the Pi again. `"cache"` also does not reliably
remove the old worker's Cache Storage; `"storage"` would, but it also wipes the
solo saves kept in IndexedDB.

## Gameplay changes from upstream

These are in the shared GameServer code and data, so the solo build has them too.

- Classic shops (`src/server/Data/Shop`; the FUN realms use `ShopFun`):
  - Caren the Barmaid (Devias, file `006`) also sells the Dragon (Dark Knight)
    and Guardian (Elf) sets.
  - Lumen the Barmaid (Lorencia, file `001`) no longer sells Box of Luck, Star
    of Sacred Birth, Heart of Love, Silver and Gold Medal, Box of Heaven, Cloak
    of Invisibility or Devil's Invitation.
- Horn of Uniria: a player with it equipped gets the zen of the monsters they
  kill straight into the inventory (`gObjMonsterPetPickUpMoney` in
  `src/server/GameServer/Monster.cpp`), and every second collects the zen on
  the ground within 5 squares that they may pick up: a party member's kill,
  anybody's zen (`UNIRIA_PICKUP_RANGE`, `CCustomPet::UniriaPickupMoney`). Not
  while a window or trade is open. Zen that would pass the zen limit stays on
  the ground.
- Skill hotkeys (Ctrl+number), the Q/W/E items, auto-attack/whisper flags and
  the chat window layout are kept per character in `option_<name>.dat` in the
  saves folder (upstream dropped them). The client sends them only when it
  leaves the game through the menu (exit, select character, select server), so
  closing the tab or a server restart keeps the ones from the last menu exit.
- The chaos machine rate follows items taken out of the box: a rate query with
  no box change since the last answer is held until the next item move
  (`CChaosBox::CGChaosMixRateRecv`). Picking an item up asks before the server
  knows it left, and the client would keep the old rate.
- Jewel of Soul and Jewel of Life succeed 65% of the time, 85% on an item with
  Luck (upstream 50%, and Life had no Luck bonus): `JewelOfSoul*` and
  `JewelOfLife*` in `src/server/Data/GameServerInfo - Common.dat`.
- The Elf's Greater Defense and Greater Damage last 10 minutes (upstream 60
  seconds): `GreaterDefenseTime`/`GreaterDamageTime` in
  `src/server/Data/GameServerInfo - Skill.dat`.
- Golden Archer: the data server answers its requests (upstream dropped them,
  so the client fell back to a broken window and nothing was saved). Renas,
  Stones and lucky numbers are kept per account in `archer_<account>.dat`; the
  Bingo draws its winners among every registered number. The Stones-for-VIP
  exchange is off (`StoneExchangeRequiredVIP*=0` in `GameServerInfo -
  Event.dat`): there are no account levels, it took the Stones for nothing.
  Renas drop from every monster, 1 kill in 200, and Stones (Rena +1) from
  monsters of level 10 or more, also 1 kill in 200
  (`src/server/Data/Item/ItemDrop.txt`); upstream never dropped either. A
  lucky number costs 10 Stones (upstream 50, `StoneExchangeRequiredLuckyNumber`
  in `GameServerInfo - Event.dat`). The Bingo draws every day at 22:22 and the
  winner gets a pack of Boxes of Kundun, one each from +1 to +5
  (`src/server/Data/EventItemBag/036 - Golden Archer Bingo.txt`).
- A whisper to a character that is not connected answers so: the data server
  replies "offline" to the GameServer's global whisper (upstream dropped it),
  and the client writes the target's name and its own "not connected" text
  (`GlobalText[482]`, "There are no users." / "No hay usuarios.") in red in
  the chat log (`gateway/test/whisper.test.cjs`).
- Guilds: the data server answers the guild requests (upstream dropped them,
  so nobody could create a guild). A level 100 character creates one at the
  Guild Master (Captain Lorence in Lorencia); members join, leave, use the
  guild chat (`@message`) and the master's notice (`@>message`), and the
  master disbands it. Every guild (name, mark, notice, score, master and
  members) is kept in `guilds.dat` in the saves folder, so characters get
  their guild back after a restart; a deleted character leaves its guild, and
  a deleted master disbands it.
- No two events overlap (upstream ran Death King and the Golden invasion
  together at 14:50 and 14:58). Even hours: Blood Castle at :00 (entry from
  :55, players out at :09), the Golden invasion at :15 (warning from :10, gone
  at :25) and, every 4 hours, Devil Square at :30 (00:30 to 20:30, entry from
  :25, out at :39). Odd hours: Tamachan at :00 for 5 minutes (also inside the
  Happy Hours, which only raise the experience), Death King at 11:15 and Red Dragon at 19:15 (warning
  5 minutes before, 10 minutes long). Happy Hour from 12:45 to 13:45 and from 20:45 to 21:45, and the
  Bingo at 22:45 (warning from 22:40, the Archer stays until 22:50)
  (`src/server/Data/Event/InvasionManager.dat`, `BonusManager.dat`,
  `GoldenArcherBingo.dat`).
- Event rewards (`gateway/test/event-rewards-data.test.cjs` checks them):
  - Blood Castle and Devil Square zen is the classic table x200 for the
    winners (Blood Castle winner and party, Devil Square 1st) and x50 for
    everybody else: from 4M (BC1) to 50M (BC6) for the winners, 0.5M to 6M
    for the rest; 6M to 12M for the Devil Square 1st, 0.75M to 2.75M for the
    2nd to 10th (`src/server/Data/Event/BloodCastle.dat`, `DevilSquare.dat`).
  - The Devil Square 1st gets random jewels (Chaos, Bless, Soul, Life or
    Creation) like the Blood Castle winners: 1, 2, 4 and 6 in Devil Square 1
    to 4 (upstream's bags had an advanced row with nothing to drop, so the
    winner got no item; `src/server/Data/EventItemBag/013` to `016`).
  - The Golden Archer in Lorencia gives a Jewel of Chaos for 10 Renas, a
    Bless for 20, two Souls for 30 and two Lifes for 40
    (`RenaExchangeRequired1` to `4` in `GameServerInfo - Event.dat`, bags
    `032` to `035`). The client window has four buttons, one per exchange.
  - A Jewel of Creation costs 50M at the shop and sells for 30M
    (`src/server/Data/Item/ItemValue.txt`; the client reads the same table).
- Golden invasion: every golden monster spawns in all of its maps each time
  (upstream gave each group a random map out of a list, and the Budge Dragon
  had spawn areas in one of its three maps only, so it often did not come).
  Budge Dragon and Goblin in Lorencia and Noria drop a Box of Kundun +1, the
  Titan in Devias +2, the Derkon in Lorencia and Devias +3, the Lizard King in
  Atlans +4 and the Tantalos in Tarkan +5. The Soldier (Devias), Vepar (Atlans)
  and Wheel (Tarkan) drop like any monster, no Box. Three of each Box dropper
  come per map (one Derkon per map). The Soldiers, Vepars and Wheels only come
  as escort: three next to each Titan, Lizard King and Tantalos, in a 7x7 box
  at one of four spots per group (twelve walkable spots per map, away from the
  safe zone, picked at random each invasion) and roaming 3 tiles at most, so
  finding one means finding the Box dropper
  (`src/server/Data/Event/InvasionManager.dat`, `Monster/MonsterSetBase.txt`,
  `EventItemBagManager.txt`; checked by `gateway/test/golden-data.test.cjs`).
  Each Box of Kundun gives one excellent item (+0, 1 to 3 excellent options)
  and the boxes go by item level with no overlap: +1 the starting sets (Pad,
  Vine, Leather, Bronze, Silk, Bone) and weapons up to level 22, +2 up to 49
  (Scale, Wind, Sphinx, Brass, Spirit, Plate), +3 up to 65 (Legendary,
  Guardian, Dragon), +4 up to 91 (Storm Crow, Black Dragon, Grand Soul,
  Divine), +5 from 92 (Dark Phoenix, Thunder Hawk, Dark Breaker, Rune Blade,
  Celestial Bow...). Every droppable weapon, shield and armor piece is in one
  box; not the Archangel weapons (upstream had the Divine Staff of Archangel
  in the +1 box) nor what does not drop (`EventItemBag/008` to `012`;
  `gateway/test/kundun-box-data.test.cjs`).
- Monster spots are packed for the DK and Elf area skills: the monsters of
  every spot box up to 40x40 (Lorencia, Dungeon, Devias, Lost Tower, Stadium,
  Atlans, Tarkan, Icarus) wander 2 tiles at most from where they spawned
  (Radio column of `Monster/MonsterSetBase.txt` section 1, upstream 10 to 30).
  Chasing a player is not limited, and the fields that cover a whole part of a
  map keep their wide roam (`gateway/test/spot-data.test.cjs`).
- Mana Shield cuts 10% + Agility/500 + Energy/2000 of every hit, up to 66%,
  so it keeps growing with the caster's stats up to about 28k Agility (or 20k
  Agility and 32k Energy); upstream divided by 50 and 200 with a 50% cap, which
  2000 Agility already reached (`GameServerInfo - Skill.dat`, read by
  `CSkillManager::SkillManaShield`; `gateway/test/skill-data.test.cjs`).
  The golden monsters stay after the 10 minutes of the invasion, until
  somebody kills them or the next Golden invasion starts and takes the
  leftovers before its own spawn; a killed one does not come back
  (`KeepMonsters` column of `Event/InvasionManager.dat`, 1 for Golden only;
  `gateway/test/golden-keep.test.cjs`).
- Every ground item goes to the client in its own viewport packet (C2 20).
  The web client reads the first entry of that packet right but steps 9 bytes
  instead of 12 to the next one (`NetRecv_20` in
  `src/client/src/Net/Recv/Recv_Viewport.cpp`), so when several items showed up
  at once (a Golden monster dying among others, a Box of Kundun opened near
  other drops, the Bingo prize) only the first one appeared on the ground.
- A chat command the server does not have answers "Unknown command" instead of
  doing nothing.
- Command window (`D` in the game, `web/app.js` section 4c): Trade, Party,
  Whisper, Guild (ask to join that player's guild) and Guild War, sent to the
  player you right-click. The page sends a plain `C1 FB { action, index, name }`
  frame and the GameServer runs the same handler as the client's own request
  (`CGCommandWindowRecv` in `src/server/GameServer/Protocol.cpp`); a name that
  no longer matches the index gets "That player is no longer here". Whisper
  only fills the chat's whisper box. The client has no Follow, Duel, Friend or
  Alliance, so the window does not offer them.

## Page controls

- Auto-attack: `F9` or the Auto button. It holds the right button; the skill
  goes where the mouse points, and left clicks on the game still work.
- Mouse lock: `F8` or the Lock button, apart from Auto. The game's cursor
  stays where the mouse is when `F8` is pressed (with the button: where the
  mouse last rested on the game) and the game gets no mouse at all until it is
  unlocked, so moving the mouse never changes Auto's aim. The top bar and the
  keyboard (skills, potions) keep working. (`F10`/`F11` stay the client's 3D
  camera.)

## Known limits

- The client's server list and the "Server Realm" tab show only the realm set
  by `MU_DIFFICULTY`. The page patches the client's hardcoded six-realm table in
  memory at startup (`muKeepServerRealm` in `web/app.js`); a list sent by the
  server would need a client rebuild (Windows-only build today).
- The Command window, `F9` and `F8` read the client's state (scene, open text
  boxes, the player under the mouse, the whisper box) from fixed heap addresses
  of this build of `web/shell_login.wasm` (`window.muGame` in `web/app.js`). A
  rebuilt client moves them: `client-bridge.test.cjs` then fails until the new
  addresses are put in (`llvm-objdump -d` shows them; see the comment there).
- The in-game Save/Import/Export buttons are hidden; saves are server-side.
- Password mode: sessions are in memory; a restart logs everybody out. A
  password change with `--set-password` does not end sessions already open until
  a restart. (Access mode has no gateway sessions: Cloudflare's session applies.)
- Access mode: an open WebSocket is checked only when it connects, so a player
  removed from the Access policy keeps playing until that socket closes.
- A logged-in player can still download the large assets repeatedly (there is
  no per-player download cap); Cloudflare's cache absorbs repeats of the
  versioned URLs.
- Trade is on, but the GameServer's duplicate-serial checks are still stubs
  (`// shortcut:` comments in `src/server/GameServer/User.cpp`), so item
  duplication through trade or the warehouse is not detected.
