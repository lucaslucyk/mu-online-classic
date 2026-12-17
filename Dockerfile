# syntax=docker/dockerfile:1
# Multiplayer gateway image (docs/DOCKER.md). CI (.github/workflows/ci.yml)
# publishes it for linux/arm64 (Raspberry Pi 4B) and linux/amd64 to
# ghcr.io/lucaslucyk/mu-online-classic; `docker compose build` builds it locally.
#
# Multi-platform builds: the stages wasm, deps and assets produce the same files
# on every architecture, so they run once on the build platform
# (FROM --platform=$BUILDPLATFORM); only test and runtime run per target
# platform (under QEMU in CI). A single-platform build is unchanged: there the
# build platform is the target platform.
#
# Targets:
#   runtime   (default, last stage) the gateway image used by compose.yaml
#   test      `docker build --target test .` runs the test suite; fails when a test fails
#   wasm-out  `docker build --target wasm-out --output type=local,dest=<dir> .`
#             exports the freshly built muserver-node.js/.wasm

# shortcut: Node 22 LTS is supported until April 2027; move to the next LTS major before then.
# Pinned by digest (the multi-platform index), so the base layers below the
# asset layer change only when this line does. Security updates of the base
# image arrive only when it is bumped (docs/DOCKER.md, "Image layout and the 220 MB layer").
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
# Same Emscripten version that produced the committed gateway/dist.
ARG EMSDK_IMAGE=emscripten/emsdk:7.0.5

# (a) GameServer wasm module (CMake target muserver_node) from source. Same
# commands as gateway/build-server.sh, with Make instead of Ninja (the emsdk
# image has no ninja; the output is byte-identical). This stage depends only on
# the sources below, so it is rebuilt only when src/server code changes. The
# node target preloads nothing, so src/server/Data is not needed here.
FROM --platform=$BUILDPLATFORM ${EMSDK_IMAGE} AS wasm
WORKDIR /src
COPY src/server/CMakeLists.txt src/server/
COPY src/server/Common src/server/Common/
COPY src/server/GameServer src/server/GameServer/
COPY src/server/Solo src/server/Solo/
RUN emcmake cmake -S src/server -B /build -G "Unix Makefiles" -DCMAKE_BUILD_TYPE=Release \
    && cmake --build /build --target muserver_node -j"$(nproc)" \
    && mkdir /out \
    && cp /build/muserver-node.js /build/muserver-node.wasm /out/ \
    && cd /out && echo "sha256 of the built module:" && sha256sum muserver-node.js muserver-node.wasm

# Export of (a) only, to compare with or refresh gateway/dist (docs/DOCKER.md).
FROM scratch AS wasm-out
COPY --from=wasm /out/ /

# (b) Production dependencies (only ws), from the lockfile alone. Built on the
# build platform, so they must be plain JavaScript: ws is, and its optional
# native helpers (bufferutil, utf-8-validate) are not installed. The check
# fails the build if a native addon ever shows up.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS deps
WORKDIR /app/gateway
COPY gateway/package.json gateway/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && if find node_modules -name '*.node' -o -name binding.gyp | grep -q .; then \
         echo 'native addon in node_modules: build stage deps for the target platform' >&2; exit 1; \
       fi

# (c) The 220 MB web/shell_login.data. This stage depends on these three files
# only, so code changes never download it again. A Git LFS pointer is replaced
# by the real file and checked against the pointer's sha256 and size.
# The result is laid out as /out/app/web/shell_login.data with timestamps derived
# from the asset's sha256 (a time between 1970 and 1978), so the runtime layer
# holding it has the same content, and therefore (same BuildKit gzip) the same
# digest, even when this stage runs again (evicted CI cache): the Pi then does
# not download the 220 MB again. A new pack gets another mtime, so the gateway's
# ETag (size + mtime) and Last-Modified (used by If-Range) change with the content.
# shortcut: the derived mtime is not monotonic; a client that revalidates with
# If-Modified-Since alone (no If-None-Match; browsers send both) may keep an old pack.
# prepare-asset.cjs also writes /assets/shell_login.data.sha256 (sha256 and size,
# read by the gateway for MU_ASSET_BASE_URL). It stays out of /out, so the asset
# layer keeps its digest; the runtime stage copies it separately.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS assets
WORKDIR /assets
COPY docker/prepare-asset.cjs web/fetch-assets.cjs web/shell_login.data ./
RUN node prepare-asset.cjs shell_login.data fetch-assets.cjs \
    && mkdir -p /out/app/web \
    && mv shell_login.data /out/app/web/ \
    && t=$((0x$(cut -c1-7 shell_login.data.sha256))) \
    && find /out -exec touch -h -d "@$t" {} +

# (d) Test suite (npm test) against the module from (a). Not part of the
# runtime image. Needs no network and no Emscripten.
FROM ${NODE_IMAGE} AS test
WORKDIR /app
COPY gateway/package.json gateway/package-lock.json gateway/
RUN cd gateway && npm ci --no-audit --no-fund
COPY src/server/Data src/server/Data
COPY src/server/test src/server/test
# The packet encryption keys the test client uses (gateway/test/lib/mu-protocol.cjs).
COPY src/client/Client/Data/Enc1.dat src/client/Client/Data/Dec2.dat src/client/Client/Data/
COPY src/client/Client/Config.ini src/client/Client/
COPY --exclude=**/shell_login.data* web/ web/
# The tests only read a few bytes of the 220 MB pack (range requests): a small stand-in.
RUN node -e "require('fs').writeFileSync('web/shell_login.data', Buffer.alloc(4096))"
COPY gateway/server.cjs gateway/
COPY gateway/lib gateway/lib
COPY gateway/public gateway/public
COPY gateway/test gateway/test
COPY --from=wasm /out/ gateway/dist/
RUN cd gateway && npm test

# (e) Runtime: the same layout as the repository under /app (server.cjs finds
# web/ and src/server/Data from its own path). Files are owned by root, so the
# node user (uid 1000) can only write to /data. Keep this stage last: it is the
# default target.
FROM ${NODE_IMAGE} AS runtime
# The asset layer first, right on the base image. --link keeps it independent of
# the layers below, so a new base image reuses the cached layer instead of
# rebuilding it. Docker's classic overlay2 store reuses a pulled layer only when
# every layer below it is unchanged: there, too, only a new base image makes
# the Pi download the 220 MB again. Then the largest and least changing layers.
COPY --link --from=assets /out/ /
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    MU_SAVE_DIR=/data/saves \
    MU_LOG_DIR=/data/logs
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY --from=deps /app/gateway/node_modules gateway/node_modules
COPY src/server/Data src/server/Data
COPY --exclude=**/shell_login.data* web/ web/
# Fails the build if the copy above replaced the verified asset (e.g. with a pointer).
RUN node -e "if (require('fs').statSync('web/shell_login.data').size <= 100 * 1024 * 1024) { console.error('web/shell_login.data is not the verified asset (COPY --exclude did not apply?)'); process.exit(1); }"
# sha256 of the asset for MU_ASSET_BASE_URL (gateway/lib/asset.cjs); never served.
COPY --from=assets /assets/shell_login.data.sha256 web/
COPY --from=wasm /out/ gateway/dist/
COPY LICENSE.md ./
COPY gateway/package.json gateway/server.cjs gateway/
COPY gateway/lib gateway/lib
COPY gateway/public gateway/public

USER node
EXPOSE 8080
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --start-interval=5s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "gateway/server.cjs"]

# Last, so a new REVISION never invalidates a cached layer. The source label
# links the GHCR package to the repository.
# shortcut: no org.opencontainers.image.licenses: the code is MIT, but the image
# also holds the Webzen game assets (LICENSE.md, section 2), which have no SPDX id.
ARG REVISION=
LABEL org.opencontainers.image.source="https://github.com/lucaslucyk/mu-online-classic" \
      org.opencontainers.image.description="MU Online multiplayer gateway: GameServer wasm under Node, web client and game assets (docs/DOCKER.md)" \
      org.opencontainers.image.revision="${REVISION}"
