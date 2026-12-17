'use strict';
// Test stand-in for Cloudflare Access: RSA keys made here, a local JWKS
// endpoint shaped like https://<team>.cloudflareaccess.com/cdn-cgi/access/certs,
// and RS256 application tokens shaped like the ones Access sends.

const crypto = require('node:crypto');
const http = require('node:http');

const TEAM_DOMAIN = 'test-team.cloudflareaccess.com';
const AUD = 'ab'.repeat(32);

function makeKey(kid) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

// claims override the defaults; `null` removes a claim.
function signToken(key, claims = {}, header = {}) {
    const now = Math.floor(Date.now() / 1000);
    const body = {
        aud: [AUD],
        email: 'player@example.com',
        exp: now + 3600,
        iat: now,
        nbf: now,
        iss: `https://${TEAM_DOMAIN}`,
        type: 'app',
        sub: 'f2d7b6b0-0000-4000-8000-000000000001',
        ...claims,
    };
    for (const k of Object.keys(body)) if (body[k] === null) delete body[k];
    const h = b64({ alg: 'RS256', kid: key.kid, typ: 'JWT', ...header });
    const p = b64(body);
    const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key.privateKey).toString('base64url');
    return `${h}.${p}.${sig}`;
}

// A JWKS server; `keys` can be replaced at any time (a key rotation).
async function startJwks(keys) {
    const srv = { keys, hits: 0, fail: false };
    srv.server = http.createServer((req, res) => {
        srv.hits++;
        if (srv.fail || req.url !== '/cdn-cgi/access/certs') {
            res.writeHead(srv.fail ? 500 : 404);
            res.end();
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ keys: srv.keys.map((k) => k.jwk), public_cert: {}, public_certs: [] }));
    });
    await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
    srv.url = `http://127.0.0.1:${srv.server.address().port}/cdn-cgi/access/certs`;
    srv.close = () => new Promise((resolve) => srv.server.close(resolve));
    return srv;
}

module.exports = { TEAM_DOMAIN, AUD, makeKey, signToken, startJwks };
