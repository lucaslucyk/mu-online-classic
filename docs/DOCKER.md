# Docker: multiplayer server on a Raspberry Pi

Runs the multiplayer gateway ([MULTIPLAYER.md](MULTIPLAYER.md)) with
`docker compose`, optionally behind a Cloudflare Tunnel. Target: a Raspberry Pi
4B (4 GB or more) with Raspberry Pi OS 64-bit; run [Verify on the Pi](#verify-on-the-pi)
once there. The same files work on any amd64 or arm64 Linux machine with Docker.
The image is built from source: the GameServer wasm module is compiled from
`src/server` during the build, so the machine needs only Docker (no Node, no
Emscripten).

| File | Role |
|---|---|
| `Dockerfile` | Stages `wasm` (GameServer module from `src/server`, Emscripten 7.0.5), `test` (the test suite) and `runtime` (Node 22, gateway, `web/`, `src/server/Data`, the verified 220 MB asset) |
| `compose.yaml` | Service `gateway`; service `cloudflared` under the `tunnel` profile |
| `.env.example` | Every setting, with safe defaults. Copy to `.env` (gitignored) |
| `data/` | Runtime data on the host (gitignored): `data/saves`, `data/logs` |

## 1. Prepare the Pi

1. Raspberry Pi OS **64-bit**: `dpkg --print-architecture` must print `arm64`.
   (`uname -m` is not enough: the 32-bit OS also boots a 64-bit kernel on a Pi 4,
   and then Docker pulls 32-bit images, which `cloudflared` does not offer.)
2. Install Docker Engine with the official script, then let your user run it:

   ```sh
   curl -fsSL https://get.docker.com -o get-docker.sh
   sudo sh get-docker.sh
   sudo usermod -aG docker "$USER"   # log out and back in afterwards
   docker compose version            # the Compose plugin comes with it
   ```

3. If `docker info` prints `WARNING: No memory limit support`, add
   `cgroup_enable=memory` to the single line in `/boot/firmware/cmdline.txt` and
   reboot; otherwise the `mem_limit` in `compose.yaml` is silently ignored.
4. Storage: saves are small synchronous writes on the game thread, so clone the
   repository onto an ext4 **USB SSD** rather than the SD card when you can
   (`data/` lives next to `compose.yaml`). Avoid exFAT/NTFS. Budget about 5 GB
   for images and build cache (the Emscripten build image is an 800 MB download
   and takes a few GB unpacked; `docker builder prune` frees it with the rest of
   the build cache, but then the next build downloads and compiles everything
   again), plus up to 1 GB of logs.

## 2. First run

```sh
GIT_LFS_SKIP_SMUDGE=1 git clone -b dev <this-repository-url> mu-online-classic
cd mu-online-classic
cp .env.example .env              # edit it: difficulty, players, ...
mkdir -p data && sudo chown 1000:1000 data
docker compose up -d --build      # first build: downloads, compiles the GameServer
docker compose ps                 # gateway should become "healthy"
curl -s http://127.0.0.1:8080/healthz   # {"ok":true}
```

- The first build downloads the Emscripten image (about 800 MB) and the 220 MB
  asset, then compiles the GameServer and the Emscripten system libraries. How
  long that takes on a Pi 4 is not measured yet. Each stage is cached: later
  builds redo only what changed, and the compile runs again only when
  `src/server` changes.
- `GIT_LFS_SKIP_SMUDGE=1` is optional: without git-lfs, `web/shell_login.data` is
  only a Git LFS pointer, and the build downloads the real file and checks its
  sha256 and size against that pointer (a mismatch fails the build). With
  git-lfs the real file is used as is. Later builds reuse the cached layer.
- The container runs as uid 1000 (`node`) and writes only to `data/`. Create
  `data/` before the first `up`: if Docker creates it, root owns it and the
  gateway stops with `MU_SAVE_DIR /data/saves is not writable by uid 1000`.
  The fix is `sudo chown -R 1000:1000 data`. On Raspberry Pi OS the first user
  is uid 1000 too (`id -u`), so you can edit the files in `data/` without sudo.
- The port is published on `127.0.0.1` only. To try it from your PC, use an SSH
  tunnel: `ssh -L 8080:127.0.0.1:8080 <user>@<pi>`, then open
  <http://localhost:8080/>. To play on the LAN without Cloudflare, see
  [MU_TRUST_PROXY](#mu_trust_proxy-and-mu_bind).

## 3. Accounts and game masters

- With `MU_ALLOW_REGISTER=true` (the default) the first login of a new name
  registers it. Once everybody has an account, set `MU_ALLOW_REGISTER=false` in
  `.env` and run `docker compose up -d`.
- Create an account or reset a password (asks twice, not echoed):

  ```sh
  docker compose exec gateway node gateway/server.cjs --set-password alice
  docker compose restart gateway    # only after a leaked password: ends open sessions
  ```

  Scripted: `printf '%s\n' "$PW" | docker compose exec -T gateway node gateway/server.cjs --set-password alice`.
- Game masters: create `data/saves/GameMaster.txt` (lowercase gateway account
  names, format in [gateway/SERVER.md](../gateway/SERVER.md#gamemastertxt)),
  then `docker compose restart gateway`. A malformed file stops the server at
  startup (`docker compose logs gateway` shows why).

## 4. Cloudflare Tunnel and Access

1. Zero Trust dashboard > Networks > Tunnels > **Create a tunnel** >
   Cloudflared. Name it, pick the Docker option and copy the token (the long
   value after `--token`). Put it in `.env` as `TUNNEL_TOKEN=...`.
2. Add a public hostname route for the tunnel: your hostname (for example
   `mu.example.com`), service type **HTTP**, URL **`gateway:8080`** (the Compose
   service name, not `localhost`).
3. Leave **HTTP Host Header** (under the route's HTTP settings) empty.
   cloudflared then forwards the original `Host`, which the gateway compares with
   the browser's `Origin` on login and on the WebSocket upgrade; with an
   override every login and WebSocket gets HTTP 403. WebSockets need no setting.
4. Start both services:

   ```sh
   docker compose --profile tunnel up -d
   docker compose --profile tunnel logs -f cloudflared   # "Registered tunnel connection"
   ```

   cloudflared waits until the gateway is healthy. To make every `docker compose`
   command include it without `--profile tunnel`, set `COMPOSE_PROFILES=tunnel`
   in `.env`. With an empty `TUNNEL_TOKEN`, cloudflared exits at once and restarts
   in a loop (`docker compose --profile tunnel ps` shows "Restarting"): set the
   token, or start without the profile.
5. Recommended: Zero Trust > Access > Applications > **Add an application** >
   Self-hosted, for the same hostname, with a policy that allows only your
   players (for example their email addresses). The gateway login still applies.
6. Cache Rule (domain > Caching > Cache Rules): hostname equals your hostname
   **and** URI path ends with `.data` **or** `.wasm` > Eligible for cache, Edge
   TTL "Use cache-control header if present". This keeps the 220 MB pack off the Pi after
   the first download. Details and limits in
   [MULTIPLAYER.md](MULTIPLAYER.md#cloudflare-tunnel-and-access).

### MU_TRUST_PROXY and MU_BIND

Behind cloudflared every request comes from the cloudflared container, so the
gateway must read the real client IP from `CF-Connecting-IP`
(`MU_TRUST_PROXY=true`); otherwise all players share one IP for the login rate
limits. Trusting that header is only safe while nothing else can reach the
gateway port, which is why both defaults go together:

| Setup | `MU_BIND` | `MU_TRUST_PROXY` |
|---|---|---|
| Tunnel only (default) | `127.0.0.1` | `true` |
| LAN only, no tunnel | `0.0.0.0` | `false` |
| Tunnel and LAN | `0.0.0.0` | `true`: LAN clients can fake their IP and dodge the rate limits; acceptable only on a LAN you trust |

Published Docker ports bypass `ufw`; use `MU_BIND`, not the firewall, to keep the
port private.

## 5. Operations

| Task | Command |
|---|---|
| Logs (gateway and GameServer) | `docker compose logs -f gateway` (rotated: 3 x 10 MB) |
| GameServer file logs | `data/logs/` (days older than `MU_LOG_DAYS` are deleted) |
| Health | `docker compose ps` or `curl -s http://127.0.0.1:8080/healthz` |
| Stop (saves every character) | `docker compose stop` (SIGTERM, 30 s grace) |
| Apply `.env` changes | `docker compose up -d` |
| Update | `git pull && docker compose up -d --build`, then `docker image prune -f` |
| Update cloudflared | Raise the tag in `compose.yaml`, then `docker compose pull cloudflared && docker compose --profile tunnel up -d`. Not a bare `docker compose pull`: it also tries to pull the locally built `mu-online-classic-gateway:local` from Docker Hub and fails |

`/healthz` answers 200 `{"ok":true}` while the GameServer module is alive and
its tick loop runs, and 503 otherwise (also during shutdown). It needs no login
and shows nothing else. A crash, an exception out of the GameServer module or a
fatal startup error exits the process with code 1, and `restart: unless-stopped`
starts the container again. Docker does **not** restart a container only
because it is unhealthy: if the process stays alive but stops answering (for
example a GameServer endless loop blocks Node), `docker compose ps` shows
"unhealthy" until you run `docker compose restart gateway`.

### Backups

Everything worth keeping is in `data/saves` (characters, warehouses, accounts,
`GameMaster.txt`). Every file is written to a temp file and renamed, so a copy
taken while the server runs has no half-written file (files may be from slightly
different moments):

```sh
tar czf ~/mu-saves-$(date +%F).tar.gz -C data saves
```

For an exact snapshot, `docker compose stop gateway` first and
`docker compose start gateway` afterwards. Restore: stop, extract into `data/`,
`sudo chown -R 1000:1000 data`, start. Do not skip the `chown -R`: the startup
check only tests that `data/saves` itself is writable, so files restored with
another owner fail later, on the first save. Never run two gateways on the same
`data/`.

## 6. The GameServer module and gateway/dist

The Docker build always compiles `gateway/dist/muserver-node.js` and `.wasm`
from `src/server` (stage `wasm`, image `emscripten/emsdk:7.0.5`, the same
Emscripten version that produced the committed files) and never uses the
committed copies (`.dockerignore` leaves `gateway/dist/` out of the build).
That stage depends only on `src/server/CMakeLists.txt`, `Common`, `GameServer`
and `Solo`, so it is cached until upstream changes the server code.

`gateway/dist` stays committed: the tests and the non-Docker setup
([MULTIPLAYER.md](MULTIPLAYER.md)) use it. The build is reproducible, so the
fresh module should be byte-identical to the committed one. To compare:

```sh
docker build --target wasm-out --output type=local,dest=/tmp/mu-wasm .
sha256sum /tmp/mu-wasm/* gateway/dist/*
```

The build log also prints both sha256 values when the stage runs (not when it is
cached; `docker compose --progress=plain build gateway` shows them).

Refresh `gateway/dist` when `src/server` changed (after a merge from upstream,
see section 8) or when the comparison above differs:

```sh
docker build --target wasm-out --output type=local,dest=gateway/dist .
docker build --target test .
git add gateway/dist && git commit -m "build(gateway): rebuild server module"
```

## 7. Tests

```sh
docker build --target test .                    # fails when a test fails
docker build --target test --progress=plain . 2>&1 | grep -E '^#[0-9]+ .*# (tests|pass|fail)'
```

The `test` stage runs `npm ci` and `npm test`. The gateway tests use the
freshly built module from the `wasm` stage; the solo web target test checks the
committed `web/muserver.*`. It needs
no network at test time and no Emscripten, and it does not include the 220 MB
asset (the tests only read a few bytes of it, so a small stand-in is used). The
stage is not part of the runtime image, and `docker compose build` skips it. A
passing run is cached; add `--no-cache-filter test` to run it again.

## 8. Keeping main in sync with upstream

`main` mirrors the original project; all deployment work lives on `dev`. The
remote `upstream` (https://github.com/andvolodko/mu-online-solo-classic.git) is
configured with pushing disabled.

```sh
git fetch upstream
git switch main
git merge --ff-only upstream/main   # fails if main was changed locally: fix that first
git push origin main
git switch dev
git merge main
git diff --stat ORIG_HEAD HEAD -- src/server   # did upstream change the server?
```

If `src/server` changed, the image picks it up on its own (stage `wasm`
rebuilds), but the committed `gateway/dist/muserver-node.*` is now stale. Run
the tests and refresh it as in [section 6](#6-the-gameserver-module-and-gatewaydist)
(on any machine with Docker, the Pi included), then `git push origin dev`. With
Emscripten installed, `gateway/build-server.sh` and `(cd gateway && npm test)`
do the same.

Then update the Pi as above. If upstream replaced `web/shell_login.data`, the
next build downloads the new file and verifies it against the new pointer.

## Verify on the Pi

Run once on the Pi, in the repository root, after everything is committed.
Each step says what to expect.

1. `dpkg --print-architecture` prints `arm64`.
   `docker version && docker compose version && docker info 2>&1 | grep -i "memory limit"`:
   no "No memory limit support" warning (otherwise see section 1, step 3).
2. `cp .env.example .env && mkdir -p data && sudo chown -R 1000:1000 data`
3. `docker compose config`: port `127.0.0.1:8080:8080`, the 5 `MU_*` variables,
   build target `runtime`, no `cloudflared` service and no error about `TUNNEL_TOKEN`.
4. `docker compose --profile tunnel config --services` lists `gateway` and `cloudflared`.
5. `docker compose --progress=plain build gateway 2>&1 | tee build.log`, then
   `grep -E "prepare-asset|sha256|muserver-node" build.log`:
   - With the LFS pointer: "OK: size and sha256 match the pointer"; with the
     real file: "real file already present".
   - The `wasm` stage built `muserver_node` and printed two sha256 lines.
6. Module from source equals the committed one:
   `docker build --target wasm-out --output type=local,dest=/tmp/mu-wasm . && sha256sum /tmp/mu-wasm/* gateway/dist/*`
   prints the same value for both `.js` files and for both `.wasm` files.
   If not, see section 6 (the image works either way: it uses the fresh build).
7. `docker build --target test --progress=plain . 2>&1 | tail -n 30`: the
   build succeeds, with `# fail 0` in the test summary.
8. `docker history mu-online-classic-gateway:local`: the `web/` COPY layer is a
   few MB, not 220 MB (`--exclude` worked); one layer of about 220 MB comes from
   `--from=assets`.
9. `docker run --rm mu-online-classic-gateway:local id` prints `uid=1000(node)`.
10. Cache check, changing the content of a clean file (BuildKit ignores mtimes,
    so `touch` proves nothing):

    ```sh
    f=gateway/public/login.html
    if git diff --quiet HEAD -- "$f"; then
      echo '<!-- cache test -->' >> "$f"
      docker compose --progress=plain build gateway 2>&1 | grep -E "prepare-asset|emcmake|CACHED"
      git checkout -- "$f"
      docker compose build gateway   # rebuild from the committed source
    else
      echo "$f has uncommitted changes: pick another file"
    fi
    ```

    The `assets` and `wasm` steps show `CACHED` (nothing downloaded or
    compiled); only the later `COPY` layers are rebuilt. `git status` is clean
    afterwards, and the final build puts the image back on the committed source.
11. `docker compose up -d && sleep 30 && docker compose ps`: gateway `(healthy)`.
    `docker inspect --format '{{json .State.Health}}' $(docker compose ps -q gateway)`
    shows results with exit code 0.
12. `curl -si http://127.0.0.1:8080/healthz`: 200, `{"ok":true}`, `Cache-Control: no-store`.
13. `docker compose logs gateway | grep -E "listening|WARNING|EROFS|EACCES"`
    shows only the "listening on" line.
14. `docker compose exec gateway sh -c 'touch /app/x; touch /tmp/x && echo tmp-ok; ls -la /data'`:
    the `/app` touch fails (read-only file system), `tmp-ok` prints, and
    `/data/saves` and `/data/logs` are owned by `node`.
15. `docker compose exec gateway node gateway/server.cjs --set-password checkuser`
    (asks twice), then `ls -la data/saves/auth/checkuser.json`: owned by uid 1000.
    Remove the throwaway account afterwards: `rm data/saves/auth/checkuser.json`.
16. Unwritable data directory, with a fresh root-owned directory (your `data/`
    is not touched):

    ```sh
    sudo mkdir /tmp/mu-rootdata
    docker run --rm -v /tmp/mu-rootdata:/data mu-online-classic-gateway:local; echo "exit $?"
    sudo rmdir /tmp/mu-rootdata
    ```

    Prints `MU_SAVE_DIR /data/saves is not writable by uid 1000 (EACCES)` and `exit 1`.
17. Restart after a crash (kills the gateway's node process with SIGKILL; PID 1
    is tini, which then exits):

    ```sh
    docker compose exec gateway node -e "const fs=require('fs');for(const p of fs.readdirSync('/proc'))if(/^\d+$/.test(p)&&+p>1&&+p!==process.pid&&fs.readFileSync('/proc/'+p+'/cmdline','utf8').includes('gateway/server.cjs'))process.kill(+p,'SIGKILL')"
    sleep 30; docker inspect --format '{{.RestartCount}} {{.State.Health.Status}}' $(docker compose ps -q gateway)
    ```

    Prints `1 healthy` (the restart count went up and the new process is healthy).
18. Shutdown: `docker compose stop gateway && docker compose logs gateway | tail -n 3`
    shows "SIGTERM: shutting down" and the "fallback SaveAll" line.
    `docker inspect --format '{{.State.ExitCode}}' $(docker compose ps -aq gateway)`
    prints `0`. Then `docker compose start gateway`.
19. `docker stats --no-stream`: the gateway memory limit is 768MiB.
20. Tunnel:
    - Put `TUNNEL_TOKEN` in `.env` and route the public hostname to
      `http://gateway:8080` with no HTTP Host Header override (section 4).
    - `docker compose --profile tunnel up -d && docker compose --profile tunnel logs cloudflared | grep -i "registered tunnel connection"`.
    - In a browser on the public hostname, log in and enter the game (WebSocket
      through the tunnel). `docker compose logs gateway | grep "connected from"`
      shows your real public IP, not 172.x.
21. `docker compose --profile tunnel logs cloudflared | grep -iE "error|permission|read-only"`
    shows no permission errors (cloudflared runs with `cap_drop: ALL`).

## Known limits

- Built on the Pi itself (no prebuilt image). First-build time on a Pi 4 is not
  measured yet; the `wasm` and `assets` stages are cached after the first build.
- Docker does not restart an unhealthy but running container (section 5).
- `MU_TRUST_PROXY` trusts the header from any client that can reach the port;
  there is no list of trusted proxy addresses.
- Node 22 LTS is supported until April 2027; bump the `Dockerfile` base image
  before then. Bump `EMSDK_IMAGE` only together with a refreshed `gateway/dist`.
