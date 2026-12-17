'use strict';
// Cloudflare Access mode: verifies the Access application token (a JWT) that
// Cloudflare adds to every request it lets through to the origin.
//
// What is checked follows Cloudflare's docs:
// https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/
//   - The token arrives in the `Cf-Access-Jwt-Assertion` request header; browser
//     requests also carry it as the `CF_Authorization` cookie. The header is
//     preferred ("the cookie is not guaranteed to be passed").
//   - Signed with RS256 by a key published at
//     https://<team>.cloudflareaccess.com/cdn-cgi/access/certs (`keys`: JWKs).
//     Match the token's `kid` against that list; the key rotates every 6 weeks
//     and the previous one stays valid for 7 days after a rotation.
//   - "confirm that `iss` matches your expected team domain
//     (https://<your-team-name>.cloudflareaccess.com) ... that `aud` contains
//     your application's AUD tag, `exp` is in the future, and `nbf` is not in
//     the future."
// Claims (application-token page of the same docs): aud (array), email, exp,
// iat, nbf, iss, type ("app" for application tokens), sub, ... A service token
// has no `email`, so it is refused here: every player is a person.
// Only node:crypto is used (no JWT library).

const crypto = require('node:crypto');
const { parseCookies } = require('./auth.cjs');

const HEADER = 'cf-access-jwt-assertion';
const COOKIE = 'CF_Authorization';
const MAX_TOKEN_BYTES = 16 * 1024;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

class AccessError extends Error {
    // status: 401 (no token), 403 (invalid token), 503 (signing keys unavailable).
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

// MU_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com" or "https://team.cloudflareaccess.com".
// Returns the host, or throws. Only a bare https host is accepted.
function parseTeamDomain(value) {
    const raw = String(value || '').trim();
    const bad = () => new Error(`MU_ACCESS_TEAM_DOMAIN must be an https:// host such as https://<team>.cloudflareaccess.com, got '${value}'`);
    if (!raw || /\s/.test(raw)) throw bad();
    let u;
    try {
        u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    } catch {
        throw bad();
    }
    if (u.protocol !== 'https:' || !u.hostname || u.username || u.password || u.port ||
        u.pathname !== '/' || u.search || u.hash || raw.endsWith('?') || raw.endsWith('#')) throw bad();
    return u.host;
}

// MU_ACCESS_AUD: the application's AUD tag (64 hex characters).
function parseAud(value) {
    const aud = String(value || '').trim();
    if (!/^[0-9a-f]{64}$/i.test(aud)) throw new Error(`MU_ACCESS_AUD must be the application's AUD tag (64 hex characters), got '${value}'`);
    return aud.toLowerCase();
}

// Reads both variables. Returns null when neither is set (password mode);
// throws when only one is set or a value is invalid (a plain startup error).
function accessConfigFromEnv(env = process.env) {
    try {
        return readAccessConfig(env);
    } catch (e) {
        throw Object.assign(e, { plain: true });
    }
}

function readAccessConfig(env) {
    const team = (env.MU_ACCESS_TEAM_DOMAIN || '').trim();
    const aud = (env.MU_ACCESS_AUD || '').trim();
    if (!team && !aud) return null;
    if (!team || !aud) throw new Error('Cloudflare Access mode needs both MU_ACCESS_TEAM_DOMAIN and MU_ACCESS_AUD');
    const teamDomain = parseTeamDomain(team);
    const cfg = { teamDomain, aud: parseAud(aud), certsUrl: `https://${teamDomain}/cdn-cgi/access/certs` };
    // Tests only: a local JWKS server instead of the team domain (http only on loopback).
    if (env.MU_ACCESS_CERTS_URL) {
        let u;
        try {
            u = new URL(env.MU_ACCESS_CERTS_URL);
        } catch {
            throw new Error('MU_ACCESS_CERTS_URL is not a URL');
        }
        const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
        if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new Error('MU_ACCESS_CERTS_URL must be https:// (or http:// on loopback)');
        cfg.certsUrl = u.href;
    }
    return cfg;
}

// The token of a request: the header if present, else the cookie. null if none.
function tokenFrom(req) {
    const h = req.headers[HEADER];
    if (typeof h === 'string' && h) return h.trim();
    const c = parseCookies(req.headers.cookie)[COOKIE];
    return c || null;
}

function decodePart(part) {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

function normalizeEmail(email) {
    if (typeof email !== 'string') return null;
    // ASCII A-Z only: a full Unicode toLowerCase folds e.g. U+212A (Kelvin sign)
    // into 'k', so two different addresses would share one identity.
    const e = email.trim().replace(/[A-Z]/g, (c) => c.toLowerCase());
    // Loose on purpose: Access verified it with the identity provider.
    if (e.length < 3 || e.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(e) || /[\u0000-\u001f\u007f]/.test(e)) return null;
    return e;
}

class AccessVerifier {
    constructor({
        teamDomain,
        aud,
        certsUrl = `https://${teamDomain}/cdn-cgi/access/certs`,
        refreshMs = 60 * 60 * 1000,         // refetch the keys in the background after this
        minRefetchMs = 30 * 1000,           // at most one fetch per this interval (unknown kid, failures)
        maxKeyAgeMs = 24 * 60 * 60 * 1000,  // keys not refreshed for this long are no longer trusted
        skewSec = 60,
        timeoutMs = 5000,
        log = () => {},
        now = Date.now,
    }) {
        this.issuer = `https://${teamDomain}`;
        this.aud = aud;
        this.certsUrl = certsUrl;
        this.refreshMs = refreshMs;
        this.minRefetchMs = minRefetchMs;
        this.maxKeyAgeMs = maxKeyAgeMs;
        this.skewSec = skewSec;
        this.timeoutMs = timeoutMs;
        this.log = log;
        this.now = now;
        this.keys = new Map(); // kid -> KeyObject
        this.fetchedAt = 0;    // last successful fetch
        this.lastAttempt = -Infinity;
        this.inflight = null;
        this.fetchCount = 0;
    }

    // Fetches the signing keys (one fetch at a time). Rejects on failure and
    // keeps the previous keys.
    refresh() {
        if (this.inflight) return this.inflight;
        this.lastAttempt = this.now();
        this.fetchCount++;
        this.inflight = (async () => {
            const res = await fetch(this.certsUrl, { signal: AbortSignal.timeout(this.timeoutMs), headers: { Accept: 'application/json' } });
            if (!res.ok) throw new Error(`HTTP ${res.status} from ${this.certsUrl}`);
            const body = await res.json();
            const keys = new Map();
            for (const jwk of Array.isArray(body && body.keys) ? body.keys : []) {
                if (!jwk || jwk.kty !== 'RSA' || typeof jwk.kid !== 'string' || (jwk.alg && jwk.alg !== 'RS256') || (jwk.use && jwk.use !== 'sig')) continue;
                try {
                    keys.set(jwk.kid, crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' }));
                } catch {
                    // An unusable key is skipped; the others still count.
                }
            }
            if (!keys.size) throw new Error(`no RS256 keys in ${this.certsUrl}`);
            this.keys = keys;
            this.fetchedAt = this.now();
            return keys.size;
        })().finally(() => { this.inflight = null; });
        return this.inflight;
    }

    _mayFetch() {
        return this.inflight || this.now() - this.lastAttempt >= this.minRefetchMs;
    }

    _haveFreshEnoughKeys() {
        return this.fetchedAt > 0 && this.now() - this.fetchedAt <= this.maxKeyAgeMs;
    }

    async _keyFor(kid) {
        const stale = !this._haveFreshEnoughKeys();
        if ((stale || !this.keys.has(kid)) && this._mayFetch()) {
            // No usable keys, or an unknown kid (a rotation): wait for a fetch.
            await this.refresh().catch((err) => this.log(`[access] cannot fetch the signing keys: ${err.message}`));
        } else if (this.now() - this.fetchedAt > this.refreshMs && this._mayFetch()) {
            // Periodic refresh in the background; the current keys stay in use meanwhile.
            this.refresh().catch((err) => this.log(`[access] cannot refresh the signing keys: ${err.message}`));
        }
        // Fail closed: without keys fetched within maxKeyAgeMs nothing is accepted.
        if (!this._haveFreshEnoughKeys()) throw new AccessError(503, 'Access signing keys unavailable');
        const key = this.keys.get(kid);
        if (!key) throw new AccessError(403, 'unknown signing key');
        return key;
    }

    // Verifies a token; resolves with { email, claims } or rejects with AccessError.
    async verify(token) {
        if (typeof token !== 'string' || !token) throw new AccessError(401, 'no Access token');
        if (token.length > MAX_TOKEN_BYTES) throw new AccessError(403, 'token too large');
        const parts = token.split('.');
        if (parts.length !== 3 || !parts.every((p) => B64URL_RE.test(p))) throw new AccessError(403, 'malformed token');
        let header;
        let claims;
        try {
            header = decodePart(parts[0]);
            claims = decodePart(parts[1]);
        } catch {
            throw new AccessError(403, 'malformed token');
        }
        if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string') throw new AccessError(403, 'unsupported token algorithm');
        if (!claims || typeof claims !== 'object' || Array.isArray(claims)) throw new AccessError(403, 'malformed token');

        const key = await this._keyFor(header.kid);
        const signature = Buffer.from(parts[2], 'base64url');
        const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, signature);
        if (!ok) throw new AccessError(403, 'bad signature');

        if (claims.iss !== this.issuer) throw new AccessError(403, 'wrong issuer');
        const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
        if (!aud.includes(this.aud)) throw new AccessError(403, 'wrong audience');
        const nowSec = this.now() / 1000;
        if (typeof claims.exp !== 'number' || claims.exp <= nowSec - this.skewSec) throw new AccessError(403, 'token expired');
        if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > nowSec + this.skewSec)) throw new AccessError(403, 'token not valid yet');
        if (claims.type !== undefined && claims.type !== 'app') throw new AccessError(403, 'not an application token');
        const email = normalizeEmail(claims.email);
        if (!email) throw new AccessError(403, 'no email in the token');
        return { email, claims };
    }

    verifyRequest(req) {
        return this.verify(tokenFrom(req));
    }
}

module.exports = {
    AccessError,
    AccessVerifier,
    accessConfigFromEnv,
    normalizeEmail,
    parseAud,
    parseTeamDomain,
    tokenFrom,
    HEADER,
    COOKIE,
};
