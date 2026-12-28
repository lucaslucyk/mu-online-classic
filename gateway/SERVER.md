# Multiplayer GameServer module (operator notes)

`gateway/dist/muserver-node.js` + `muserver-node.wasm` are the GameServer built
for Node (`SOLO_MULTIPLAYER=1`). They run on plain Node (no native build), so the
Raspberry Pi only needs Node and these two files plus the `src/server/Data` folder.

Rebuild on a dev machine with Emscripten: `gateway/build-server.sh`, or without
it through Docker (`docker build --target wasm-out ...`, see
[docs/DOCKER.md](../docs/DOCKER.md#6-the-gameserver-module-and-gatewaydist)).
Tests: `cd gateway && npm test`. The gateway itself is described in
[docs/MULTIPLAYER.md](../docs/MULTIPLAYER.md).

## Directories the host mounts (NODEFS)

| Mount point | Host directory | Access |
|---|---|---|
| `/Data` | a copy of `src/server/Data` | read only (never written) |
| `/saves` | the save directory | read/write |
| `/logs` | the log directory | append; one `<LOG_DIR>/YYYY-MM-DD.txt` per day |

If `/logs` is not mounted, file logs are disabled. Each daily file stops at
8 MB: one line `-- daily log size cap reached ... --` marks it, and later lines
of that day only go to stdout (a client can make the server log a line per
chat packet). The module never deletes log files; the gateway removes days
older than `MU_LOG_DAYS` (see docs/MULTIPLAYER.md).

## Save directory

| File | Content |
|---|---|
| `account_<account>.dat` | character list of an account |
| `char_<name>.dat` | one character |
| `warehouse_<account>.dat` | warehouse of an account |
| `item_serial.dat` | item serial reservation (4 bytes); keep it with the saves |
| `GameMaster.txt` | game masters (optional, see below) |
| `*.tmp` | a save in progress; a leftover one after a crash can be deleted |

Every save is written to `<file>.tmp` and renamed over `<file>`. Back up the
whole directory while the server is stopped, or after `SoloServer_SaveAll`.

Account and character names are 1 to 10 characters of `A-Z a-z 0-9 _`.
Character names are unique across accounts, ignoring case.

- A character delete writes the account file first and removes `char_<name>.dat`
  only once that write succeeded; otherwise it reports failure and changes
  nothing (the name stays taken).
- Each `char_<name>.dat` names its account. A load is refused, and a save is
  skipped, when that account is not the session's, even if the account file
  lists the character.
- `SoloServer_SaveAll` cancels open trades first (items go back to their
  owners), like a normal disconnect.

## Gateway login files (not read by the module)

The gateway keeps its own files in the same save directory; the GameServer never
opens them. Back them up with the saves.

| Path | Mode | Content |
|---|---|---|
| `auth/<account>.json` | password mode | scrypt hash of the account's password (`--set-password`, `MU_ALLOW_REGISTER`) |
| `identities/email-<sha256>.json` | Cloudflare Access mode | `{email, account, created}`: the Access email (ASCII letters lowercased; the file name is its sha256) and its game account |
| `identities/account-<account>.json` | Cloudflare Access mode | the account's claim, so one account has at most one email |

Cloudflare Access mode is on when `MU_ACCESS_TEAM_DOMAIN` and `MU_ACCESS_AUD`
are set: every request needs a valid Access token, a player picks an unused
account name on the first visit, and the admin links existing accounts with
`node gateway/server.cjs --link-identity <email> <account>`. `MU_ALLOW_REGISTER`
and `--set-password` only apply to password mode. Details, logout and adding
players: [docs/MULTIPLAYER.md](../docs/MULTIPLAYER.md#cloudflare-access-mode).
`MU_ACCESS_CERTS_URL` (tests only) replaces the signing-key URL
`https://<team domain>/cdn-cgi/access/certs`; plain `http://` is accepted only
on loopback.

## GameMaster.txt

`<saveDir>/GameMaster.txt` is read once at startup. When it is missing nobody is
a game master. The shipped `Data/Util/GameMaster.txt` is ignored by this build.

```
//Account	Character	Level
"alice"		"Hero1"		2
end
```

- One entry per line: account (the name the gateway binds to the session), character
  name, level. Both names are matched exactly (case-sensitive).
- Level `1` = GameMaster, `2` = Administrator (the `#GameMaster` column of
  `Data/Command.txt` is the minimum level of each command).
- The file must end with a line `end`. A malformed file stops the server at startup.
- At most 100 entries.
- Restart the server after editing it.

In this build `/gm`, `/make`, `/makeset`, `/drop`, `/makemob`, `/addmoney`,
`/submoney`, `/evo`, `/global`, `/gmove`, `/gmoveall`, `/chase`, `/bring`,
`/disconnect`, `/fireworks`, `/tamastart`, `/hhstart`, `/bingostart`, `/skin` (re-skins any online player)
and `/clearinv` always need an entry here (level 1 or more), whatever
`Command.txt` says. `/setlevel <level> [character]` and
`/setstats <str> <agi> <vit> <ene> [character]` (rewrite the level or base stats
of the caller or of any online character, then save it) need a level `2`
(Administrator) entry. `/gm on|off` only toggles the GM authority of a listed
character. The commands left open to everyone (`/move`, `/post`, `/str`, `/agi`,
`/vit`, `/ene`, `/reset`, `/grandreset`, `/pkclear`, `/ware`, `/onlines`,
`/war`, `/soccer`, `/re`) act only on the caller or send a normal game request.

## Difficulty

The difficulty (0 Easy, 1 Medium, 2 Hard, 3-5 the FUN variants) is chosen once,
before `SoloServer_Init`, and cannot change while the process runs.
Player-to-player trade follows `TradeSwitch` in `Data/GameServerInfo - Common.dat`.
