'use strict';
// The 220 MB web/shell_login.data from a CDN instead of the gateway
// (MU_ASSET_BASE_URL; docs/DOCKER.md, "Client asset on GitHub Pages").
// .github/workflows/pages.yml publishes it at <base>/assets/<sha256>/shell_login.data,
// so the gateway needs the sha256 of its own copy to build that URL.

const crypto = require('node:crypto');
const fs = require('node:fs');

// '' (unset: the page loads the pack from the gateway, as before) or the base
// URL without trailing slashes. Anything but a plain https:// URL is refused.
function parseAssetBaseUrl(value) {
    if (value === undefined || value === '') return '';
    let url = null;
    if (/^https:\/\/[^\s?#]+$/i.test(value)) {
        try {
            url = new URL(value);
        } catch {
            url = null;
        }
    }
    if (!url || url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
        // The value is not echoed: it may hold credentials, and this goes to the logs.
        throw Object.assign(new Error(`MU_ASSET_BASE_URL must be an https:// URL without query, fragment or credentials ` +
            `(for example https://<user>.github.io/<repo>), or empty to serve the game assets from this server`), { plain: true });
    }
    return url.href.replace(/\/+$/, '');
}

function assetUrl(base, sha256) {
    return `${base}/assets/${sha256}/shell_login.data`;
}

const SIDECAR_RE = /^([0-9a-f]{64}) (\d+)\s*$/;

// `<file>.sha256` sidecars are for the gateway only: never served over HTTP.
function isSidecar(file) {
    return /\.sha256$/i.test(file);
}

// { sha256, size, source } of `file`. The Docker image has `<file>.sha256`
// ("<sha256> <size>", written by docker/prepare-asset.cjs at build time); it is
// used when its size matches the file. Otherwise the file is hashed here,
// streamed in 1 MB chunks so the event loop stays responsive: a few seconds for
// 220 MB on a Raspberry Pi 4 (no SHA instructions in its CPU; an SD card is slower still).
async function assetId(file) {
    const st = await fs.promises.stat(file);
    try {
        const m = SIDECAR_RE.exec(await fs.promises.readFile(`${file}.sha256`, 'utf8'));
        if (m && Number(m[2]) === st.size) return { sha256: m[1], size: st.size, source: `${file}.sha256` };
    } catch {
        // No sidecar: hash the file.
    }
    const hash = crypto.createHash('sha256');
    let size = 0;
    for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) {
        hash.update(chunk);
        size += chunk.length;
    }
    return { sha256: hash.digest('hex'), size, source: 'hashed at startup' };
}

module.exports = { parseAssetBaseUrl, assetUrl, assetId, isSidecar };
