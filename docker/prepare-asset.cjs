'use strict';
// Docker build step: makes sure web/shell_login.data is the real ~220 MB asset.
//
// Usage: node prepare-asset.cjs <shell_login.data> <fetch-assets.cjs>
//
// - Git LFS pointer (a clone without git-lfs): downloads the real file with
//   fetch-assets.cjs, then checks its sha256 and size against the pointer.
// - Real file (a clone with git-lfs): only checks that it is larger than 100 MB.
// Any mismatch exits nonzero, which fails the image build.
// Then writes <shell_login.data>.sha256 ("<sha256> <size>"): the gateway builds
// the MU_ASSET_BASE_URL asset URL from it (gateway/lib/asset.cjs).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LFS_MAGIC = 'version https://git-lfs.github.com/spec';
const MIN_REAL_SIZE = 100 * 1024 * 1024;

function fail(msg) {
    console.error(`[prepare-asset] ${msg}`);
    process.exit(1);
}

function sha256(file) {
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(1024 * 1024);
    try {
        for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n));
    } finally {
        fs.closeSync(fd);
    }
    return hash.digest('hex');
}

function writeSidecar(file, hash, size) {
    fs.writeFileSync(`${file}.sha256`, `${hash} ${size}\n`);
}

const [assetArg, fetchArg] = process.argv.slice(2);
if (!assetArg || !fetchArg) fail('usage: node prepare-asset.cjs <shell_login.data> <fetch-assets.cjs>');
const asset = path.resolve(assetArg);
if (!fs.existsSync(asset)) fail(`${asset} is missing`);

const head = (() => {
    const fd = fs.openSync(asset, 'r');
    const buf = Buffer.alloc(1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    return buf.subarray(0, n).toString('utf8');
})();
if (!head.startsWith(LFS_MAGIC)) {
    const size = fs.statSync(asset).size;
    // shortcut: without the pointer there is no hash to compare; size is the only check.
    if (size <= MIN_REAL_SIZE) fail(`${asset} is ${size} bytes: neither a Git LFS pointer nor the real asset`);
    console.log(`[prepare-asset] real file already present (${size} bytes)`);
    writeSidecar(asset, sha256(asset), size);
    process.exit(0);
}

const oid = /^oid sha256:([0-9a-f]{64})$/m.exec(head);
const size = /^size (\d+)$/m.exec(head);
if (!oid || !size) fail(`${asset} looks like a Git LFS pointer but has no oid/size`);
const want = { sha256: oid[1], size: Number(size[1]) };
console.log(`[prepare-asset] Git LFS pointer: downloading ${want.size} bytes (sha256 ${want.sha256})`);

const r = spawnSync(process.execPath, [path.resolve(fetchArg)], {
    env: { ...process.env, MU_FETCH_DIR: path.dirname(asset) },
    stdio: 'inherit',
});
if (r.status !== 0) fail(`fetch-assets.cjs failed (exit ${r.status})`);

const gotSize = fs.statSync(asset).size;
if (gotSize !== want.size) fail(`size mismatch: got ${gotSize}, pointer says ${want.size}`);
const gotHash = sha256(asset);
if (gotHash !== want.sha256) fail(`sha256 mismatch: got ${gotHash}, pointer says ${want.sha256}`);
writeSidecar(asset, gotHash, gotSize);
console.log('[prepare-asset] OK: size and sha256 match the pointer');
