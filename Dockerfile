# syntax=docker/dockerfile:1
# Multiplayer gateway image: `docker compose up -d --build` (see docs/DOCKER.md).
# Multi-arch base images: builds natively on linux/arm64 (Raspberry Pi 4B) and linux/amd64.
#
# Targets:
#   runtime   (default, last stage) the gateway image used by compose.yaml
#   test      `docker build --target test .` runs the test suite; fails when a test fails
#   wasm-out  `docker build --target wasm-out --output type=local,dest=<dir> .`
#             exports the freshly built muserver-node.js/.wasm

# shortcut: Node 22 LTS is supported until April 2027; move to the next LTS major before then.
ARG NODE_IMAGE=node:22-bookworm-slim
# Same Emscripten version that produced the committed gateway/dist.
ARG EMSDK_IMAGE=emscripten/emsdk:7.0.5

# (a) GameServer wasm module (CMake target muserver_node) from source. Same
# commands as gateway/build-server.sh, with Make instead of Ninja (the emsdk
# image has no ninja; the output is byte-identical). This stage depends only on
# the sources below, so it is rebuilt only when src/server code changes. The
# node target preloads nothing, so src/server/Data is not needed here.
FROM ${EMSDK_IMAGE} AS wasm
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

# (b) Production dependencies (only ws), from the lockfile alone.
FROM ${NODE_IMAGE} AS deps
WORKDIR /app/gateway
COPY gateway/package.json gateway/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# (c) The 220 MB web/shell_login.data. This stage depends on these three files
# only, so code changes never download it again. A Git LFS pointer is replaced
# by the real file and checked against the pointer's sha256 and size.
FROM ${NODE_IMAGE} AS assets
WORKDIR /assets
COPY docker/prepare-asset.cjs web/fetch-assets.cjs web/shell_login.data ./
RUN node prepare-asset.cjs shell_login.data fetch-assets.cjs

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
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    MU_SAVE_DIR=/data/saves \
    MU_LOG_DIR=/data/logs
WORKDIR /app
RUN mkdir /data && chown node:node /data
# Largest and least changing layers first.
COPY --from=deps /app/gateway/node_modules gateway/node_modules
COPY --from=assets /assets/shell_login.data web/shell_login.data
COPY src/server/Data src/server/Data
COPY --exclude=**/shell_login.data* web/ web/
# Fails the build if the copy above replaced the verified asset (e.g. with a pointer).
RUN node -e "if (require('fs').statSync('web/shell_login.data').size <= 100 * 1024 * 1024) { console.error('web/shell_login.data is not the verified asset (COPY --exclude did not apply?)'); process.exit(1); }"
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
