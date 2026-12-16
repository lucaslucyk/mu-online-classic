#!/usr/bin/env bash
# Builds the multiplayer GameServer for Node (CMake target muserver_node) and
# copies muserver-node.js/.wasm into gateway/dist/.
#
# Needs Emscripten (emcmake/emcc), cmake and ninja. Run it on a dev machine;
# the Raspberry Pi only needs Node and the files in gateway/dist/. Without
# Emscripten, the Docker build does the same (docs/DOCKER.md, stage wasm).
#
# Usage: gateway/build-server.sh [build-dir]
#   EMSDK_ENV   path to emsdk_env.sh (default: ~/emsdk/emsdk_env.sh), only used
#               when emcmake is not already on PATH.
set -euo pipefail

GATEWAY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${GATEWAY_DIR}/.." && pwd)"
BUILD_DIR="${1:-${REPO_DIR}/src/server/build/node}"
DIST_DIR="${GATEWAY_DIR}/dist"

if ! command -v emcmake >/dev/null 2>&1; then
    EMSDK_ENV="${EMSDK_ENV:-${HOME}/emsdk/emsdk_env.sh}"
    if [[ ! -f "${EMSDK_ENV}" ]]; then
        echo "emcmake not found and ${EMSDK_ENV} does not exist" >&2
        exit 1
    fi
    # shellcheck disable=SC1090
    source "${EMSDK_ENV}" >/dev/null
fi

emcmake cmake -S "${REPO_DIR}/src/server" -B "${BUILD_DIR}" -G Ninja -DCMAKE_BUILD_TYPE=Release
ninja -C "${BUILD_DIR}" muserver_node

mkdir -p "${DIST_DIR}"
cp "${BUILD_DIR}/muserver-node.js" "${BUILD_DIR}/muserver-node.wasm" "${DIST_DIR}/"
echo "Copied muserver-node.js and muserver-node.wasm to ${DIST_DIR}"
