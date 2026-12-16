'use strict';
// gateway/lib/asset.cjs: MU_ASSET_BASE_URL parsing and the asset's sha256
// (sidecar file from the Docker build, or hashed at startup).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseAssetBaseUrl, assetUrl, assetId, isSidecar } = require('../lib/asset.cjs');

test('parseAssetBaseUrl: empty means off, https URLs are normalised, anything else is refused', () => {
    assert.equal(parseAssetBaseUrl(undefined), '');
    assert.equal(parseAssetBaseUrl(''), '');
    assert.equal(parseAssetBaseUrl('https://lucaslucyk.github.io/mu-online-classic'), 'https://lucaslucyk.github.io/mu-online-classic');
    assert.equal(parseAssetBaseUrl('https://lucaslucyk.github.io/mu-online-classic//'), 'https://lucaslucyk.github.io/mu-online-classic');
    assert.equal(parseAssetBaseUrl('HTTPS://CDN.Example'), 'https://cdn.example');
    for (const bad of ['http://cdn.example', 'garbage', 'cdn.example/mu', '//cdn.example', 'ftp://cdn.example', 'https://',
        'https://cdn.example/?v=1', 'https://cdn.example/#x', 'https://u:p@cdn.example', 'https://cdn .example', ' https://cdn.example']) {
        assert.throws(() => parseAssetBaseUrl(bad), (err) => err.plain === true && /MU_ASSET_BASE_URL must be an https:\/\/ URL/.test(err.message), bad);
    }
    assert.throws(() => parseAssetBaseUrl('https://user:s3cret@cdn.example'), (err) => !err.message.includes('s3cret'), 'credentials are not logged');
});

test('isSidecar: the sha256 sidecar is never served, the asset and other files are', () => {
    for (const file of ['/app/web/shell_login.data.sha256', '/app/web/SHELL_LOGIN.DATA.SHA256', '/app/web/x.sha256']) {
        assert.equal(isSidecar(file), true, file);
    }
    for (const file of ['/app/web/shell_login.data', '/app/web/sha256.js', '/app/web/shell_login.data.sha256.txt', '/app/web/index.html']) {
        assert.equal(isSidecar(file), false, file);
    }
});

test('assetUrl: content-addressed layout of .github/workflows/pages.yml', () => {
    assert.equal(assetUrl('https://cdn.example/x', 'ab'.repeat(32)), `https://cdn.example/x/assets/${'ab'.repeat(32)}/shell_login.data`);
});

test('assetId: the sidecar when its size matches, otherwise the file is hashed', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-asset-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'shell_login.data');
    const bytes = crypto.randomBytes(3 * 1024 * 1024 + 17); // several read chunks
    fs.writeFileSync(file, bytes);
    const real = crypto.createHash('sha256').update(bytes).digest('hex');

    let id = await assetId(file);
    assert.deepEqual([id.sha256, id.size, id.source], [real, bytes.length, 'hashed at startup'], 'no sidecar');

    const recorded = 'cd'.repeat(32);
    fs.writeFileSync(`${file}.sha256`, `${recorded} ${bytes.length}\n`);
    id = await assetId(file);
    assert.deepEqual([id.sha256, id.size], [recorded, bytes.length], 'sidecar used as is');

    fs.writeFileSync(`${file}.sha256`, `${recorded} ${bytes.length + 1}\n`);
    assert.equal((await assetId(file)).sha256, real, 'stale sidecar (other size) ignored');

    fs.writeFileSync(`${file}.sha256`, 'not a hash\n');
    assert.equal((await assetId(file)).sha256, real, 'malformed sidecar ignored');

    await assert.rejects(assetId(path.join(dir, 'missing.data')), { code: 'ENOENT' });
});
