# Docker: multiplayer server on a Raspberry Pi

Runs the multiplayer gateway ([MULTIPLAYER.md](MULTIPLAYER.md)) with
`docker compose`, optionally behind a Cloudflare Tunnel. Target: a Raspberry Pi
4B (4 GB or more) with Raspberry Pi OS Lite 64-bit or Ubuntu Server (arm64);
run [Verify on the Pi](#verify-on-the-pi) once there. The same files work on
any amd64 or arm64 Linux machine with Docker.

GitHub Actions does the heavy work: it compiles the GameServer wasm module from
`src/server`, runs the tests and publishes the image for arm64 and amd64 to the
GitHub Container Registry as `ghcr.io/lucaslucyk/mu-online-classic`. The Pi only
pulls that image (no Node, no Emscripten, no build), and with
[auto-deploy](#9-auto-deploy) it follows the `dev` branch on its own. Building
on the Pi still works as a [fallback](#10-building-the-image-on-the-pi-fallback).

| File | Role |
|---|---|
| `Dockerfile` | Stages `wasm` (GameServer module from `src/server`, Emscripten 7.0.5), `test` (the test suite) and `runtime` (Node 22, gateway, `web/`, `src/server/Data`, the verified 220 MB asset) |
| `.github/workflows/ci.yml` | On pull requests to `dev`: tests and builds the image for both platforms. On pushes to `dev`: tests, then publishes `:dev` and `:sha-<commit>` |
| `.github/workflows/pages.yml` | On pushes to `dev` that touch the asset: publishes the 220 MB `web/shell_login.data` on the fork's GitHub Pages site ([Client asset on GitHub Pages](#client-asset-on-github-pages)) |
| `compose.yaml` | Service `gateway` (image from GHCR, `build:` as local fallback); service `cloudflared` under the `tunnel` profile |
| `.env.example` | Every setting, with safe defaults. Copy to `.env` (gitignored) |
| `data/` | Runtime data on the host (gitignored): `data/saves`, `data/logs` |
| `docker/deploy.sh`, `docker/mu-deploy.*`, `docker/install-autodeploy.sh` | Auto-deploy: a systemd timer that deploys new `dev` commits (section 9) |
| `compose.override.yaml`, `.deploy/` | Written by `docker/deploy.sh` (gitignored): the pinned image tag and the deploy state |

## 1. Prepare the Pi

1. A **64-bit** OS: `dpkg --print-architecture` must print `arm64`.
   (`uname -m` is not enough: the 32-bit Raspberry Pi OS also boots a 64-bit
   kernel on a Pi 4, and then Docker pulls 32-bit images, which neither this
   image nor `cloudflared` offers.)
2. Install Docker Engine with the official script, then let your user run it:

   ```sh
   curl -fsSL https://get.docker.com -o get-docker.sh
   sudo sh get-docker.sh
   sudo usermod -aG docker "$USER"   # log out and back in afterwards
   docker compose version            # the Compose plugin comes with it
   ```

3. If `docker info` prints `WARNING: No memory limit support`, the firmware
   booted the kernel with `cgroup_disable=memory` and the `mem_limit` in
   `compose.yaml` is silently ignored. Run this in an interactive terminal on the
   Pi (sudo asks for the password), from the repository:

   ```sh
   sudo bash docker/pi-enable-memory-cgroup.sh && sudo reboot
   ```

   It appends `cgroup_memory=1 cgroup_enable=memory` to the single line of
   `/boot/firmware/cmdline.txt`, checks the write and keeps a `.bak`. After the
   reboot, `cat /sys/fs/cgroup/cgroup.controllers` must list `memory`.
4. Storage: saves are small synchronous writes on the game thread, so clone the
   repository onto an ext4 **USB SSD** rather than the SD card when you can
   (`data/` lives next to `compose.yaml`). Avoid exFAT/NTFS. Budget about 1 GB
   for images (the Node base image, the 220 MB asset layer, and the current
   and previous gateway image, which share most layers), plus up to 1 GB of
   logs. A local build ([section 10](#10-building-the-image-on-the-pi-fallback))
   needs a few GB more.

## 2. First run

### The image on GHCR (once)

A fork starts with the workflows it inherited turned off. Before the first push
to `dev`, open the fork's **Actions** tab on GitHub and enable workflows;
otherwise the push runs no CI and nothing is published. That also turns on
upstream's `deploy.yml` ("Deploy to GitHub Pages", on pushes to `main`). A
repository has only one Pages site, and in this fork it belongs to `pages.yml`
(the [client asset](#client-asset-on-github-pages)); `deploy.yml` would
replace it with the solo build on every `git push origin main` (section 8),
using Git LFS bandwidth for the checkout. Disable it; the file stays unchanged,
so `main` still mirrors upstream (`-R`: with an `upstream` remote, `gh` would
otherwise pick that repository):

```sh
gh workflow disable "Deploy to GitHub Pages" -R lucaslucyk/mu-online-classic
```

The first push to `dev` after that creates the package `mu-online-classic`
under your account. Check its visibility after that first publish (your
profile > Packages > `mu-online-classic`): GitHub's documentation does not
agree on whether a package that a workflow creates starts private or inherits
the public repository's visibility. If it is **Private**, pick one:

- **Public** (simplest: the Pi pulls without a login). On GitHub: your profile >
  Packages > `mu-online-classic` > Package settings > Danger Zone > **Change
  visibility** > Public. This cannot be undone. The image then is public too,
  including the upstream game assets in `web/` (Webzen's intellectual property,
  see [LICENSE.md](../LICENSE.md); this repository already publishes the same
  files through Git LFS, and upstream also through its GitHub Pages site).
- **Private**: log in on the Pi, as the user that runs `docker compose` and the
  auto-deploy. GHCR only accepts a personal access token (classic); give it
  only the `read:packages` scope
  (<https://github.com/settings/tokens/new?scopes=read:packages>):

  ```sh
  docker login ghcr.io -u <your-github-user>   # paste the token as the password
  ```

  The token is stored in `~/.docker/config.json`. When it expires, pulls fail
  and the auto-deploy logs that it waits for the image.

Check: `docker manifest inspect ghcr.io/lucaslucyk/mu-online-classic:dev` lists
`arm64` and `amd64` (plus `unknown` entries: the build attestations).

The workflow links the package to the repository (it publishes with the
workflow's `GITHUB_TOKEN`, and the image has the label
`org.opencontainers.image.source`). A pull request, also one from a fork, only
tests and builds; only a push to `dev` (or a manual run on `dev`) can publish.

### Start

```sh
GIT_LFS_SKIP_SMUDGE=1 git clone -b dev https://github.com/lucaslucyk/mu-online-classic.git
cd mu-online-classic
cp .env.example .env              # edit it: difficulty, players, ...
mkdir -p data && sudo chown 1000:1000 data
docker compose pull               # the first time: the Node base image and the 220 MB asset
docker compose up -d --no-build
docker compose ps                 # gateway should become "healthy"
curl -s http://127.0.0.1:8080/healthz   # {"ok":true}
```

- `--no-build`: when the pull failed (private package without `docker login`,
  no network), `up` stops with an error instead of quietly building the image
  on the Pi. `docker compose pull` itself only warns when the gateway image
  cannot be pulled, because the service also has a `build:` section.
- `MU_IMAGE_TAG` in `.env` selects the tag: `dev` (default, the newest `dev`
  commit that passed CI) or `sha-<full commit hash>`. With auto-deploy the
  pinned tag in `compose.override.yaml` wins (section 9).
- `GIT_LFS_SKIP_SMUDGE=1` skips the 220 MB `web/shell_login.data` download when
  git-lfs is installed: the image brings its own verified copy, and only a local
  build reads that file (a pointer is fine there too).
- The container runs as uid 1000 (`node`) and writes only to `data/`. Create
  `data/` before the first `up`: if Docker creates it, root owns it and the
  gateway stops with `MU_SAVE_DIR /data/saves is not writable by uid 1000`.
  The fix is `sudo chown -R 1000:1000 data`. On Raspberry Pi OS and Ubuntu the
  first user is uid 1000 too (`id -u`), so you can edit the files in `data/`
  without sudo.
- The port is published on `127.0.0.1` only. To try it from your PC, use an SSH
  tunnel: `ssh -L 8080:127.0.0.1:8080 <user>@<pi>`, then open
  <http://localhost:8080/>. To play on the LAN without Cloudflare, see
  [MU_TRUST_PROXY](#mu_trust_proxy-and-mu_bind).

### Moving from the image built on the Pi (once)

Earlier versions of this setup built the image on the Pi as
`mu-online-classic-gateway:local`. Once the gateway runs the GHCR image
(`docker compose ps` shows it healthy), free the several GB the old build used:

```sh
docker image rm mu-online-classic-gateway:local emscripten/emsdk:7.0.5
docker builder prune -af   # the build cache: a later local build (section 10) starts from scratch
```

`docker image rm` refuses an image that a container still uses: then the
gateway does not run the GHCR image yet.

## 3. Accounts and game masters

### Cloudflare Access mode (this deployment)

With `MU_ACCESS_TEAM_DOMAIN` and `MU_ACCESS_AUD` set in `.env` (`.env.example`
has the values for `mu.lucaslucyk.app`), the Cloudflare Access login is the
only login: no game password, no registration, no gateway session. Section 4,
step 5 sets up the Access application. Details:
[MULTIPLAYER.md](MULTIPLAYER.md#cloudflare-access-mode).

- **Adding a player:** add their email to the Access application's policy (Zero
  Trust > Access > Applications > the application > Policies). Nothing to do on
  the Pi.
- **First visit:** after the Access PIN/login, a player without a game account
  gets a page to choose an account name. Only unused names are accepted;
  existing accounts cannot be taken from that page.
- **Existing accounts** (characters made in password mode, for example) are
  linked to their owner's email by the admin; it takes effect at once:

  ```sh
  docker compose exec gateway node gateway/server.cjs --link-identity owner@example.com owner
  ```

  It refuses an account already linked to another email. The links are files
  in `data/saves/identities/` (back them up with the rest of `data/saves`).
- **Logout:** `https://<hostname>/api/logout` (redirects to Cloudflare's
  `/cdn-cgi/access/logout`).
- Every request needs the Access token, so the hostname must be behind the
  Access application; anything that reaches the port directly gets HTTP 401.
  Only `/healthz` is open (the container health check).
- `MU_ALLOW_REGISTER` and `--set-password` below only apply to password mode
  (both `MU_ACCESS_*` empty), which stays available for local tests or a setup
  without Access.

### Password mode

- With `MU_ALLOW_REGISTER=true` (the default) the first login of a new name
  registers it. Once everybody has an account, set `MU_ALLOW_REGISTER=false` in
  `.env` and run `docker compose up -d --no-build`.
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
   docker compose --profile tunnel up -d --no-build
   docker compose --profile tunnel logs -f cloudflared   # "Registered tunnel connection"
   ```

   cloudflared waits until the gateway is healthy. To make every `docker compose`
   command include it without `--profile tunnel`, set `COMPOSE_PROFILES=tunnel`
   in `.env`. With an empty `TUNNEL_TOKEN`, cloudflared exits at once and restarts
   in a loop (`docker compose --profile tunnel ps` shows "Restarting"): set the
   token, or start without the profile.
5. Zero Trust > Access > Applications > **Add an application** > Self-hosted,
   for the same hostname, with a policy that allows only your players (their
   email addresses). Copy its **Application Audience (AUD) Tag** (Additional
   settings) and your team domain (Zero Trust > Settings) into `.env` as
   `MU_ACCESS_AUD` and `MU_ACCESS_TEAM_DOMAIN`, then
   `docker compose up -d --no-build`: Access becomes the only login
   ([section 3](#cloudflare-access-mode-this-deployment)). `docker compose logs
   gateway | grep access` shows `Cloudflare Access mode: <n> signing key(s)`
   (Cloudflare publishes more than one and rotates them).
   Without those two values the gateway's own password login applies on top of
   Access.
6. Cache Rule (domain > Caching > Cache Rules): hostname equals your hostname
   **and** URI path ends with `.data` **or** `.wasm` > Eligible for cache, Edge
   TTL "Use cache-control header if present". With `MU_ASSET_BASE_URL` set
   ([Client asset on GitHub Pages](#client-asset-on-github-pages)) the 220 MB
   pack comes from GitHub, and for `.data` the rule only matters on the
   fallback path; without it, it keeps the pack off the Pi after the first
   download. Details and limits in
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

### Client asset on GitHub Pages

The game page, the login and the WebSocket stay on the Pi (same-origin session
cookie, Cloudflare Access in front, all unchanged); only the 220 MB
`web/shell_login.data` is downloaded from the fork's GitHub Pages site, so the
Pi's upload no longer limits how fast players get in.

- **Publishing.** `.github/workflows/pages.yml` runs on pushes to `dev` that
  change `web/shell_login.data` (the Git LFS pointer), `docker/prepare-asset.cjs`,
  `web/fetch-assets.cjs` or the workflow itself, and on demand
  (`gh workflow run pages.yml --ref dev -R lucaslucyk/mu-online-classic`). It
  checks out without LFS, reads the pointer's sha256 and size, downloads the
  file with `docker/prepare-asset.cjs` (the same sources and checks as the
  Docker build; no Git LFS bandwidth) unless the Actions cache already has it
  for that sha256, verifies it again and deploys the site.
- **URL layout** (content-addressed: a new asset gets a new URL, so it can be
  cached forever):

  | URL | Content |
  |---|---|
  | `https://lucaslucyk.github.io/mu-online-classic/assets/<sha256>/shell_login.data` | the asset |
  | `https://lucaslucyk.github.io/mu-online-classic/assets/manifest.json` | `{"oid", "size", "path", "commit"}` of the current asset |
  | `https://lucaslucyk.github.io/mu-online-classic/` | a short note; there is no game on this site |

- **The gateway.** With `MU_ASSET_BASE_URL` set (`.env`; `.env.example` has
  `https://lucaslucyk.github.io/mu-online-classic`), the gateway puts
  `assetUrl` = `<MU_ASSET_BASE_URL>/assets/<sha256>/shell_login.data` and
  `assetSize` into `window.MU_GATEWAY`. The sha256 is that of the gateway's own
  copy: the image build records it in `web/shell_login.data.sha256` (not
  served). Without that file (a gateway run outside Docker) it hashes the file
  at startup, before it starts listening: a few seconds on a Pi 4, streamed so
  the process stays responsive. Only `https://` URLs without query or fragment
  are accepted; anything else stops the gateway at startup with an error
  naming `MU_ASSET_BASE_URL`. The startup log shows the URL it uses
  (`game assets for the page: ...`).
- **The browser.** `web/app.js` loads the pack from `assetUrl` (CORS, no
  cookies, no referrer, so GitHub does not see your hostname). If that request
  fails (network error, non-2xx), it downloads the Pi's copy instead; if the
  download breaks off or ends short, it fetches only the rest from the Pi with a
  Range request. A successful download from GitHub never touches the Pi's copy.
  The service worker keeps the GitHub copy in a cache of its own that survives
  web updates (`CACHE_VERSION` bumps), so returning players download it again
  only when the asset itself changes. On a first visit, before the service
  worker controls the page, the page stores its own download in that cache, so
  each browser downloads the pack from GitHub once.
- **First deploy.** After pushing this to `dev`, the push runs `pages.yml`
  (Actions tab, "Pages (client asset)"; about 5 minutes on a cache miss). Check
  `https://lucaslucyk.github.io/mu-online-classic/assets/manifest.json`: its
  `oid` must equal the first field of
  `docker compose exec gateway cat web/shell_login.data.sha256`. Then add the
  `MU_ASSET_BASE_URL=...` line to `.env` on the Pi (an existing `.env` does not
  get it from `.env.example`) and run `docker compose up -d --no-build`. In the
  browser's network panel, `shell_login.data` now comes from `lucaslucyk.github.io`.
- **Order of deploys.** When the asset changes, `ci.yml` and `pages.yml` run in
  parallel. Until both are live, the URL the gateway hands out does not exist
  yet (or any more), and players get the Pi's copy through the fallback.
- **Turning it off.** Remove or empty `MU_ASSET_BASE_URL` in `.env` and run
  `docker compose up -d --no-build`: everything comes from the Pi again, as
  before.
- **Limits.** GitHub Pages: 1 GB per site, 10 minutes per deploy, and a soft
  bandwidth limit of 100 GB per month. Pages sends the pack gzip-compressed
  (about 160 MB on the wire), so that is roughly 600 full downloads (new
  browsers or asset changes) a month.
  The workflow's Actions cache entry (220 MB) counts against the repository's
  10 GB cache, which the Docker build cache of `ci.yml` also uses. The site is
  public: anyone can download the asset without logging in (it is the same
  upstream file this repository already publishes through Git LFS, see
  [LICENSE.md](../LICENSE.md)).
- **Cloudflare.** The Cache Rule for `.data` (section 4, step 6) is now only
  needed for the fallback path; keep it for `.wasm` and for when GitHub fails.

## 5. Operations

| Task | Command |
|---|---|
| Logs (gateway and GameServer) | `docker compose logs -f gateway` (rotated: 3 x 10 MB) |
| GameServer file logs | `data/logs/` (days older than `MU_LOG_DAYS` are deleted) |
| Health | `docker compose ps` or `curl -s http://127.0.0.1:8080/healthz` |
| Stop (saves every character) | `docker compose stop` (SIGTERM, 30 s grace) |
| Apply `.env` changes | `docker compose up -d --no-build` |
| Update | With auto-deploy: nothing, or deploy now (section 9). Without: `git pull --ff-only && docker compose pull && docker compose up -d --no-build`, then `docker image prune -f` |
| Update cloudflared | Raise the tag in `compose.yaml` (on `dev`, so auto-deploy picks it up), or by hand: `docker compose pull cloudflared && docker compose --profile tunnel up -d --no-build` |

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

The image always compiles `gateway/dist/muserver-node.js` and `.wasm` from
`src/server` (stage `wasm`, image `emscripten/emsdk:7.0.5`, the same
Emscripten version that produced the committed files) and never uses the
committed copies (`.dockerignore` leaves `gateway/dist/` out of the build).
That stage depends only on `src/server/CMakeLists.txt`, `Common`, `GameServer`
and `Solo`, so CI reuses its cached result until upstream changes the server
code. In a multi-platform build it runs once, on the build machine: the module
is the same for arm64 and amd64.

`gateway/dist` stays committed: the tests and the non-Docker setup
([MULTIPLAYER.md](MULTIPLAYER.md)) use it. The build is reproducible, so the
fresh module should be byte-identical to the committed one. To compare, on any
machine with Docker (a PC is faster than the Pi):

```sh
docker build --target wasm-out --output type=local,dest=/tmp/mu-wasm .
sha256sum /tmp/mu-wasm/* gateway/dist/*
```

The build log also prints both sha256 values when the stage runs (not when it is
cached; `docker build --progress=plain --target wasm-out ...` shows them).

Refresh `gateway/dist` when `src/server` changed (after a merge from upstream,
see section 8) or when the comparison above differs:

```sh
docker build --target wasm-out --output type=local,dest=gateway/dist .
docker build --target test .
git add gateway/dist && git commit -m "build(gateway): rebuild server module"
```

## 7. Tests

CI runs the test suite (the Dockerfile stage `test`, on amd64) for every pull
request to `dev` and every push to `dev`, before it builds or publishes the
image; the Pi does not run it. To run it yourself, on any machine with Docker:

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
the tests and refresh it as in [section 6](#6-the-gameserver-module-and-gatewaydist),
then `git push origin dev`. With Emscripten installed,
`gateway/build-server.sh` and `(cd gateway && npm test)` do the same.

The push to `dev` runs CI, which publishes the new image; auto-deploy then
updates the Pi (section 9). If upstream replaced `web/shell_login.data`, CI
downloads the new file and verifies it against the new pointer, and `pages.yml`
publishes it on GitHub Pages ([Client asset on GitHub Pages](#client-asset-on-github-pages)).

## 9. Auto-deploy

A systemd timer on the Pi runs `docker/deploy.sh` every 2 minutes:

1. A pull request to `dev`: CI runs the tests and builds the image for arm64
   and amd64 (nothing is pushed). Merge it when it is green.
2. The push to `dev`: CI tests again, then publishes
   `ghcr.io/lucaslucyk/mu-online-classic:sha-<commit>` and `:dev`.
3. The Pi sees that `origin/dev` moved and waits until `:sha-<commit>` exists
   (up to 120 minutes: the test and publish jobs may take up to 60 each; each
   check exits at once, so the timer is never blocked).
4. It pulls the image, fast-forwards the checkout, pins the tag in
   `compose.override.yaml` and runs
   `docker compose up -d --no-build --wait --wait-timeout 300`.
5. If the services do not become healthy in time, it puts back the previous
   commit, pin and image, starts them again and skips the failed commit until
   `dev` moves. On success it removes older `sha-*` images (it keeps the
   current and the previous one), the `:dev` image of the unpinned setup once
   it is not the previous one either, and dangling images, and logs the
   deployed commits.

Nothing is built or tested on the Pi. Only the newest `dev` commit is deployed:
commits pushed in quick succession are deployed together. `COMPOSE_PROFILES`
from `.env` applies (keep `COMPOSE_PROFILES=tunnel` there so cloudflared is
part of every deploy).

Why the pin: Compose reads `compose.override.yaml` next to `compose.yaml` on
every command, so a manual `docker compose ps`, `logs`, `pull` or
`up -d --no-build` uses exactly the image the deploy chose. The pin also
removes the `build:` section (`!reset`), so neither `up` nor a stray `build` can
build on the Pi while auto-deploy runs. `.env` is never touched.

### Install

On the Pi, as your normal user (in the `docker` group, owner of the clone), with
the first run (section 2) done:

```sh
sudo docker/install-autodeploy.sh
```

It installs `mu-deploy.service` and `mu-deploy.timer` into
`/etc/systemd/system` for your user and this repository path, and starts the
timer. Run it again after a `git pull` that changed the unit files; it is
idempotent. The first run does nothing while the checkout already is at
`origin/dev`; the next push to `dev` is deployed.

| Task | Command |
|---|---|
| Logs | `journalctl -u mu-deploy.service -f` (`-n 100` for the last runs) |
| Next run | `systemctl list-timers mu-deploy.timer` |
| Deploy now | `sudo systemctl start mu-deploy.service` (returns when the run is done) |
| Pause | `sudo systemctl disable --now mu-deploy.timer` (stays paused after a reboot) |
| Resume | `sudo systemctl enable --now mu-deploy.timer` |
| Uninstall | `sudo docker/install-autodeploy.sh --uninstall` (the containers keep running) |
| What runs | `cat compose.override.yaml`, `docker compose images gateway` |

Optional settings, in a drop-in (`sudo systemctl edit mu-deploy.service`,
`[Service]` then `Environment=NAME=value`): `MU_DEPLOY_WAIT_MIN` (minutes to
wait for CI, default 120), `MU_DEPLOY_UP_TIMEOUT` (seconds for `up --wait`,
default 300), `MU_IMAGE_REPO` (default: `ghcr.io/<owner>/<repo>` of the
`origin` remote).

### Recovery

A failed commit is logged once and then skipped quietly. The refusals (local
changes, force push, a foreign `compose.override.yaml`) change nothing and are
logged as errors on every run until they are fixed.

- **Failed deploy** (rolled back): the log shows the last 40 gateway log lines.
  Fix it with a new commit on `dev`; that commit is deployed normally. To retry
  the same commit: `rm .deploy/failed`.
- **Image never published** (CI failed, or a private package without login):
  after 120 minutes the commit is marked failed. Fix CI or the login, then
  run CI again (**Re-run all jobs** on the failed run's page, or
  `gh workflow run ci.yml --ref dev -R lucaslucyk/mu-online-classic`) or push
  a new commit, and `rm .deploy/failed` to retry the old one. The Actions tab
  has no **Run workflow** button for CI: GitHub shows it only for workflow
  files on the default branch (`main`, which mirrors upstream); the `gh`
  command works once a push to `dev` has run CI.
- **Local changes** to tracked files: `git status`, then commit, stash or
  `git checkout -- <file>` them. Untracked and ignored files (`.env`, `data/`)
  are fine.
- **Force push or local commits** on `dev`: inspect with
  `git log --oneline --graph HEAD origin/dev`, then
  `git reset --keep $(git merge-base HEAD origin/dev)`; the next run deploys
  `origin/dev`.
- **A `compose.override.yaml` of your own**: the deploy owns that file name.
  Move your settings into `compose.yaml` on `dev`, or uninstall auto-deploy.
- **Rollback failed** (the server may be down): pause the timer, look at
  `docker compose ps` and `docker compose logs gateway`, put a known good state
  back by hand (for example `git reset --keep <commit>`, put that commit's
  `sha-<commit>` into the `image:` line of `compose.override.yaml`, keeping its
  first line, and run `docker compose up -d --no-build`), then
  `rm .deploy/inprogress` and resume.
- **Back to building on the Pi**: pause or uninstall, `rm compose.override.yaml`
  (section 10).

### Branch protection and runners

Suggested rule for `dev` (Settings > Rules > Rulesets, or Branches): require a
pull request and the status checks `test` and `image` from the CI workflow,
and block force pushes. On pushes to `dev` the `image` job is skipped
(`publish` runs instead); GitHub treats a job skipped by its condition as
passed.

No self-hosted runner on the Pi: GitHub recommends self-hosted runners only for
private repositories, because a pull request from a fork of a public repository
can run code on the runner machine. It would also put the builds back on the
Pi. The Pi only reads from GitHub (`git fetch`, image pulls) and needs no
credentials for a public package.

## 10. Building the image on the Pi (fallback)

Without the registry, for example to test a local change:

```sh
docker compose build gateway      # or: docker compose up -d --build
```

Pause auto-deploy first and remove `compose.override.yaml` (its `!reset`
removes the `build:` section). The local build gets the same name as the
registry image (`ghcr.io/lucaslucyk/mu-online-classic:dev`, or your
`MU_IMAGE_TAG`), so the next `docker compose pull` replaces it again.

- The first build downloads the Emscripten image (about 800 MB) and the 220 MB
  asset, then compiles the GameServer and the Emscripten system libraries; it
  is slow on a Pi 4 (not measured). Each stage is cached: later builds redo only
  what changed, and the compile runs again only when `src/server` changes.
  `docker builder prune` frees the build cache, but then the next build starts
  from scratch.
- Without git-lfs, `web/shell_login.data` is only a Git LFS pointer, and the
  build downloads the real file and checks its sha256 and size against that
  pointer (a mismatch fails the build). With git-lfs the real file is used as is.
- Cache check, changing the content of a clean file (BuildKit ignores mtimes,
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
  afterwards.

### Image layout and the 220 MB layer

In a multi-platform build (CI) the stages `wasm`, `deps` and `assets` run once,
on the build machine (`FROM --platform=$BUILDPLATFORM`); only `test` and
`runtime` run per platform, arm64 under QEMU. The asset is copied with
`COPY --link` into a layer of its own, right on the Node base image, with
timestamps derived from its sha256: a new base image, new dependencies or new
code reuse that layer as it is (same digest), so a deploy downloads only the
changed layers, not the 220 MB again. `--link` reuses the cached layer; the
derived timestamps make a rebuilt layer (after GitHub evicted the cache)
byte-identical too, as long as the asset and the BuildKit version are
unchanged. Step 20 of the checklist below checks it.

Whether the Pi skips that layer depends on Docker's image store (checklist
step 1):

- **containerd image store** (`docker info -f '{{.DriverStatus}}'` shows
  `io.containerd.snapshotter.v1`; the default on fresh installs of Docker
  Engine 29 and later): a layer whose digest is already on the Pi is never
  downloaded again.
- **classic overlay2 store** (for example a Pi upgraded from an older Docker):
  a pulled layer is reused only when every layer below it is unchanged too.
  The asset layer sits directly on the base image, so a new base image makes
  the Pi download the 220 MB again; code and dependency changes do not.

The base image is pinned by digest (`ARG NODE_IMAGE` in the `Dockerfile`), so
it changes only when you bump it, and that is also the only way Debian and Node
security fixes reach the image. Bump it now and then (and move to the next LTS
tag before Node 22 ends in April 2027):

```sh
docker buildx imagetools inspect node:22-bookworm-slim | grep -m1 Digest   # Digest: sha256:...
```

Put that digest after `node:22-bookworm-slim@` in the `ARG NODE_IMAGE=` line
and push to `dev`; CI builds and publishes, and auto-deploy rolls it out.

## Verify on the Pi

Run once on the Pi, in the repository root, after CI has published `:dev`
(section 2). Each step says what to expect. Nothing here builds on the Pi; the
wasm build and the tests run in CI (sections 6 and 7 have the optional local
commands).

1. `dpkg --print-architecture` prints `arm64`.
   `docker version && docker compose version && docker info 2>&1 | grep -i "memory limit"`:
   no "No memory limit support" warning (otherwise see section 1, step 3).
   `docker info -f '{{.DriverStatus}}'` shows `io.containerd.snapshotter.v1`
   (the containerd image store). Otherwise it is the classic overlay2 store,
   which downloads the 220 MB asset layer again whenever the base image is
   bumped ([Image layout](#image-layout-and-the-220-mb-layer)).
2. `cp .env.example .env && mkdir -p data && sudo chown -R 1000:1000 data`
3. `docker compose config`: port `127.0.0.1:8080:8080`, the 8 `MU_*` variables,
   image `ghcr.io/lucaslucyk/mu-online-classic:dev` (or the pinned `sha-...`
   once auto-deploy ran), build target `runtime` (no `build:` once pinned), no
   `cloudflared` service and no error about `TUNNEL_TOKEN`.
4. `docker compose --profile tunnel config --services` lists `gateway` and `cloudflared`.
5. `docker manifest inspect ghcr.io/lucaslucyk/mu-online-classic:dev | grep '"architecture"'`
   shows `arm64` and `amd64` (and `unknown` for the attestations).
6. `docker compose pull gateway`, then
   `img=$(docker compose config --images gateway)` and
   `docker image inspect --format '{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$img"`:
   prints `arm64` and the commit CI built (for `:dev`, the newest `dev` commit
   that passed CI: compare with `git rev-parse origin/dev`).
7. `docker history "$img"`: one layer of about 220 MB (`COPY /out/ /`, the
   asset); the `web/` COPY layer is a few MB, not 220 MB (`--exclude` worked).
8. `docker run --rm "$img" id` prints `uid=1000(node)`.
9. `docker compose up -d --no-build && sleep 30 && docker compose ps`: gateway `(healthy)`.
   `docker inspect --format '{{json .State.Health}}' $(docker compose ps -q gateway)`
   shows results with exit code 0.
10. `curl -si http://127.0.0.1:8080/healthz`: 200, `{"ok":true}`, `Cache-Control: no-store`.
11. `docker compose logs gateway | grep -E "listening|WARNING|EROFS|EACCES"`
    shows only the "listening on" line.
12. `docker compose exec gateway sh -c 'touch /app/x; touch /tmp/x && echo tmp-ok; ls -la /data'`:
    the `/app` touch fails (read-only file system), `tmp-ok` prints, and
    `/data/saves` and `/data/logs` are owned by `node`.
13. `docker compose exec gateway node gateway/server.cjs --link-identity check@example.com checkuser`,
    then `ls -la data/saves/identities/`: two files, owned by uid 1000. Remove
    the throwaway link afterwards:
    `rm data/saves/identities/account-checkuser.json data/saves/identities/email-$(printf %s check@example.com | sha256sum | cut -d' ' -f1).json`.
    In password mode use
    `--set-password checkuser` and `data/saves/auth/checkuser.json` instead.
14. Unwritable data directory, with a fresh root-owned directory (your `data/`
    is not touched):

    ```sh
    sudo mkdir /tmp/mu-rootdata
    docker run --rm -v /tmp/mu-rootdata:/data "$img"; echo "exit $?"
    sudo rmdir /tmp/mu-rootdata
    ```

    Prints `MU_SAVE_DIR /data/saves is not writable by uid 1000 (EACCES)` and `exit 1`.
15. Restart after a crash (kills the gateway's node process with SIGKILL; PID 1
    is tini, which then exits):

    ```sh
    docker compose exec gateway node -e "const fs=require('fs');for(const p of fs.readdirSync('/proc'))if(/^\d+$/.test(p)&&+p>1&&+p!==process.pid&&fs.readFileSync('/proc/'+p+'/cmdline','utf8').includes('gateway/server.cjs'))process.kill(+p,'SIGKILL')"
    sleep 30; docker inspect --format '{{.RestartCount}} {{.State.Health.Status}}' $(docker compose ps -q gateway)
    ```

    Prints `1 healthy` (the restart count went up and the new process is healthy).
16. Shutdown: `docker compose stop gateway && docker compose logs gateway | tail -n 3`
    shows "SIGTERM: shutting down" and the "fallback SaveAll" line.
    `docker inspect --format '{{.State.ExitCode}}' $(docker compose ps -aq gateway)`
    prints `0`. Then `docker compose start gateway`.
17. `docker stats --no-stream`: the gateway memory limit is 768MiB.
18. Tunnel:
    - Put `TUNNEL_TOKEN` in `.env` and route the public hostname to
      `http://gateway:8080` with no HTTP Host Header override (section 4).
    - `docker compose --profile tunnel up -d --no-build && docker compose --profile tunnel logs cloudflared | grep -i "registered tunnel connection"`.
    - In a browser on the public hostname, log in and enter the game (WebSocket
      through the tunnel). `docker compose logs gateway | grep "connected from"`
      shows your real public IP, not 172.x.
    - Access mode: only the Access login appears (no game password page); a
      new email gets the account-choice page once. `curl -si http://127.0.0.1:8080/`
      on the Pi answers 401 (no Access token).
19. `docker compose --profile tunnel logs cloudflared | grep -iE "error|permission|read-only"`
    shows no permission errors (cloudflared runs with `cap_drop: ALL`).
20. Auto-deploy (section 9), with `COMPOSE_PROFILES=tunnel` in `.env` if you use
    the tunnel:
    - `sudo docker/install-autodeploy.sh` prints the commands;
      `systemctl list-timers mu-deploy.timer` shows the next run, and
      `journalctl -u mu-deploy.service -n 20` shows runs that end without output
      (nothing to deploy).
    - Merge a harmless pull request into `dev`. While CI runs, the journal shows
      "waiting up to 120 min for CI to publish ...:sha-<commit>"; within about
      2 minutes after the publish job ends, "deploying ..." and
      "deployed <commit>:" with the commit list.
    - `head -n 5 compose.override.yaml` names `sha-<commit>`, `git rev-parse HEAD`
      prints that commit, `docker compose ps` shows gateway `(healthy)` and, with
      the tunnel profile, cloudflared running.
    - The asset layer was not downloaded again: for the previous and the new
      tag, `docker manifest inspect -v ghcr.io/lucaslucyk/mu-online-classic:sha-<commit> | grep -E '"(digest|size)"'`
      shows the same digest for the about 220 MB layer.
21. Rollback: on a test branch, make the health check fail in a way CI does not
    test, by adding `healthcheck: {test: ["CMD", "false"]}` to the `gateway`
    service in `compose.yaml`; merge it into `dev`. After the publish, the
    journal shows "deploying ...", then within about 4 minutes (start period
    plus three failed checks) "deploy of <commit> failed: rolling back", the gateway logs and "rolled back to
    <previous commit>". `docker compose ps` is healthy on the old image and
    `cat .deploy/failed` names the bad commit. Revert it on `dev`; the revert is
    deployed normally.

## Known limits

- The Pi follows `dev` only through the published image: if CI is down, nothing
  is deployed (section 9 has the manual path; section 10 builds locally).
- A newly published package may be private until you change it (section 2).
- Docker does not restart an unhealthy but running container (section 5).
- `MU_TRUST_PROXY` trusts the header from any client that can reach the port;
  there is no list of trusted proxy addresses.
- The Node base image is pinned by digest: it gets security fixes only when
  you bump it, and Node 22 LTS is supported until April 2027
  ([Image layout](#image-layout-and-the-220-mb-layer)). Bump `EMSDK_IMAGE` only together with a refreshed `gateway/dist`.
