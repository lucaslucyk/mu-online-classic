'use strict';
// Gateway accounts: name validation, scrypt password hashes on disk, rate
// limits for failed logins and in-memory login sessions.

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { promisify } = require('node:util');

const scrypt = promisify(crypto.scrypt);

// Same whitelist as SoloServer_SetSessionAccount and the save file names.
const ACCOUNT_RE = /^[A-Za-z0-9_]{1,10}$/;
const PASSWORD_MIN = 6;
const PASSWORD_MAX = 128; // bytes (UTF-8); bounds the scrypt input

// scrypt cost: N=2^14, r=8 uses 16 MB and about 50-100 ms on a Raspberry Pi 4B.
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

// Returns the canonical (lowercase) account name, or null when invalid.
// The GameServer matches online accounts case-insensitively but uses the name
// as given in file names, so every caller must use the canonical form.
function canonicalAccount(name) {
    if (typeof name !== 'string' || !ACCOUNT_RE.test(name)) return null;
    return name.toLowerCase();
}

function validPassword(password) {
    if (typeof password !== 'string') return false;
    const len = Buffer.byteLength(password, 'utf8');
    return len >= PASSWORD_MIN && len <= PASSWORD_MAX;
}

async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const hash = await scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT_MAXMEM });
    return { algo: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString('base64'), hash: hash.toString('base64') };
}

// Rejects records whose parameters would make verification expensive or
// meaningless (a tampered or truncated file must not become a DoS or a bypass).
function parseRecord(rec) {
    if (!rec || rec.algo !== 'scrypt') return null;
    const { N, r, p } = rec;
    if (!Number.isInteger(N) || N < 1024 || N > 1 << 17 || (N & (N - 1)) !== 0) return null;
    if (!Number.isInteger(r) || r < 1 || r > 16 || !Number.isInteger(p) || p < 1 || p > 4) return null;
    if (128 * N * r * p > SCRYPT_MAXMEM / 2) return null;
    const salt = Buffer.from(String(rec.salt || ''), 'base64');
    const hash = Buffer.from(String(rec.hash || ''), 'base64');
    if (salt.length < 16 || hash.length < 32 || hash.length > 128) return null;
    return { N, r, p, salt, hash };
}

async function verifyPassword(password, rec) {
    const parsed = parseRecord(rec);
    if (!parsed) return false;
    const actual = await scrypt(password, parsed.salt, parsed.hash.length, { N: parsed.N, r: parsed.r, p: parsed.p, maxmem: SCRYPT_MAXMEM });
    return crypto.timingSafeEqual(actual, parsed.hash);
}

// Burns the same scrypt time as a real check, so unknown accounts cannot be
// told apart by response time when registration is off.
let dummyRecord = null;
async function verifyDummy(password) {
    if (!dummyRecord) dummyRecord = await hashPassword('dummy-password');
    await verifyPassword(password, dummyRecord);
    return false;
}

// One JSON file per account: <dir>/<account>.json.
class AccountStore {
    constructor(dir) {
        this.dir = dir;
    }

    init() {
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    }

    file(account) {
        if (canonicalAccount(account) !== account) throw new Error('non-canonical account name');
        return path.join(this.dir, `${account}.json`);
    }

    async get(account) {
        try {
            return JSON.parse(await fs.promises.readFile(this.file(account), 'utf8'));
        } catch (e) {
            if (e.code === 'ENOENT') return null;
            throw e;
        }
    }

    // Creates the account; returns false if it already exists. The record is
    // written and fsynced to a temp file, then hard-linked into place, so the
    // create is atomic and never overwrites an account registered concurrently.
    async create(account, password) {
        const target = this.file(account);
        const rec = { ...(await hashPassword(password)), created: new Date().toISOString() };
        const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        const fh = await fs.promises.open(tmp, 'wx', 0o600);
        try {
            await fh.writeFile(JSON.stringify(rec) + '\n');
            await fh.sync();
        } finally {
            await fh.close();
        }
        try {
            await fs.promises.link(tmp, target);
            return true;
        } catch (e) {
            if (e.code === 'EEXIST') return false;
            throw e;
        } finally {
            await fs.promises.unlink(tmp).catch(() => {});
        }
    }

    // Admin path (server.cjs --set-password): creates the account or replaces
    // its password. Written to a temp file, fsynced and renamed into place.
    async setPassword(account, password) {
        const target = this.file(account);
        const old = await this.get(account);
        const rec = { ...(await hashPassword(password)), created: (old && old.created) || new Date().toISOString(), changed: new Date().toISOString() };
        const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        const fh = await fs.promises.open(tmp, 'wx', 0o600);
        try {
            await fh.writeFile(JSON.stringify(rec) + '\n');
            await fh.sync();
        } finally {
            await fh.close();
        }
        try {
            await fs.promises.rename(tmp, target);
        } catch (e) {
            await fs.promises.unlink(tmp).catch(() => {});
            throw e;
        }
        return !old;
    }
}

// Rate-limit key for a client address: IPv6 clients usually control a whole
// /64, so they share one bucket per /64. IPv4 (and anything else) is kept as is.
function ipKey(ip) {
    const s = String(ip || '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
    if (!net.isIPv6(s)) return s;
    const [head, tail] = s.split('%')[0].toLowerCase().split('::');
    const left = head ? head.split(':') : [];
    let right = tail !== undefined && tail ? tail.split(':') : [];
    if (right.length && right[right.length - 1].includes('.')) right = right.slice(0, -1).concat(['0', '0']); // embedded IPv4
    const groups = tail === undefined ? left : left.concat(Array(Math.max(0, 8 - left.length - right.length)).fill('0'), right);
    return groups.slice(0, 4).map((g) => parseInt(g || '0', 16).toString(16)).join(':') + '::/64';
}

// Fixed-window counter per key (IP address or account). The table holds at
// most maxKeys keys. When it is full, a new key evicts the oldest key that is
// not blocked (count below the limit), so a flood of cheap distinct keys can
// neither keep a fresh key out nor reset a blocked key's counter. Only when
// every key is blocked does it fail closed and refuse new keys.
class RateLimiter {
    // evictBlocked: when full of blocked keys, evict the oldest instead of
    // failing closed. Use it for limiters whose keys are cheap to mint (counted
    // before any validation), where failing closed would lock everyone out.
    constructor({ limit, windowMs, maxKeys = 10000, evictBlocked = false }) {
        this.limit = limit;
        this.windowMs = windowMs;
        this.maxKeys = maxKeys;
        this.evictBlocked = evictBlocked;
        this.entries = new Map(); // insertion order = window start order
    }

    // Milliseconds until `key` may try again, or 0 when it is not blocked.
    retryAfter(key, now = Date.now()) {
        const e = this.entries.get(key);
        if (!e || e.resetAt <= now) {
            if (!e && !this._room(now, false)) return Math.min(this.windowMs, 60000); // full of blocked keys: fail closed
            return 0;
        }
        return e.count >= this.limit ? e.resetAt - now : 0;
    }

    // Counts one attempt. Returns false (nothing counted) when the table is
    // full of blocked keys; callers check retryAfter first, which already
    // refuses that case.
    hit(key, now = Date.now()) {
        let e = this.entries.get(key);
        if (!e || e.resetAt <= now) {
            if (!e && !this._room(now, true)) return false;
            e = { count: 0, resetAt: now + this.windowMs };
            this.entries.delete(key);
            this.entries.set(key, e);
        }
        e.count++;
        return true;
    }

    // True when a new key fits: drops expired keys, then (with `evict`) the
    // oldest key that is not blocked. Without `evict` it only checks.
    _room(now, evict) {
        if (this.entries.size < this.maxKeys) return true;
        this.prune(now);
        if (this.entries.size < this.maxKeys) return true;
        for (const [k, e] of this.entries) {
            if (e.count < this.limit) {
                if (evict) this.entries.delete(k);
                return true;
            }
        }
        if (!this.evictBlocked) return false;
        if (evict) this.entries.delete(this.entries.keys().next().value);
        return true;
    }

    // Takes back one hit (an attempt counted up front that turned out fine).
    unhit(key) {
        const e = this.entries.get(key);
        if (e && e.count > 0) e.count--;
    }

    reset(key) {
        this.entries.delete(key);
    }

    prune(now = Date.now()) {
        // Fixed windows and re-insert on a new window keep entries in resetAt
        // order, so the first live entry ends the scan.
        for (const [k, e] of this.entries) {
            if (e.resetAt > now) break;
            this.entries.delete(k);
        }
    }
}

// Remembers, per account, the IP keys that logged in to it successfully within
// ttlMs (bounded: maxPerAccount keys per account, maxAccounts accounts; the
// oldest go first). Lets the owner's known IPs skip the per-account backstop.
class RecentLogins {
    constructor({ ttlMs, maxAccounts = 10000, maxPerAccount = 8 }) {
        this.ttlMs = ttlMs;
        this.maxAccounts = maxAccounts;
        this.maxPerAccount = maxPerAccount;
        this.byAccount = new Map(); // account -> Map(ipKey -> expiresAt)
    }

    add(account, ipKey, now = Date.now()) {
        const keys = this.byAccount.get(account) || new Map();
        this.byAccount.delete(account);
        keys.delete(ipKey);
        keys.set(ipKey, now + this.ttlMs);
        while (keys.size > this.maxPerAccount) keys.delete(keys.keys().next().value);
        this.byAccount.set(account, keys);
        while (this.byAccount.size > this.maxAccounts) this.byAccount.delete(this.byAccount.keys().next().value);
    }

    has(account, ipKey, now = Date.now()) {
        const keys = this.byAccount.get(account);
        const exp = keys && keys.get(ipKey);
        if (exp === undefined) return false;
        if (exp > now) return true;
        keys.delete(ipKey);
        return false;
    }
}

// Bounds concurrent scrypt work: `max` jobs run, up to `maxQueue` wait, and
// tryAcquire() returns null beyond that (the caller answers 503). scrypt runs
// on the libuv threadpool, which static file serving shares.
class Semaphore {
    constructor({ max, maxQueue }) {
        this.max = max;
        this.maxQueue = maxQueue;
        this.running = 0;
        this.queue = [];
    }

    hasRoom() {
        return this.running < this.max || this.queue.length < this.maxQueue;
    }

    // Resolves with a release() function once a slot is free, or returns null
    // right away when the queue is full.
    tryAcquire() {
        if (!this.hasRoom()) return null;
        return new Promise((resolve) => {
            const grant = () => {
                this.running++;
                let released = false;
                resolve(() => {
                    if (released) return;
                    released = true;
                    this.running--;
                    const next = this.queue.shift();
                    if (next) next();
                });
            };
            if (this.running < this.max) grant();
            else this.queue.push(grant);
        });
    }
}

// shortcut: sessions live in memory, so a gateway restart logs everybody out;
// persist them (or use Cloudflare Access identity headers) if that becomes annoying.
class SessionStore {
    constructor({ ttlMs = 7 * 24 * 3600 * 1000, maxPerAccount = 5 } = {}) {
        this.ttlMs = ttlMs;
        this.maxPerAccount = maxPerAccount;
        this.sessions = new Map(); // token -> { account, expiresAt }
    }

    create(account, now = Date.now()) {
        const mine = [...this.sessions].filter(([, s]) => s.account === account);
        // Oldest first (Map keeps insertion order): drop the excess.
        for (let i = 0; i <= mine.length - this.maxPerAccount; i++) this.sessions.delete(mine[i][0]);
        const token = crypto.randomBytes(32).toString('base64url');
        this.sessions.set(token, { account, expiresAt: now + this.ttlMs });
        return token;
    }

    get(token, now = Date.now()) {
        if (typeof token !== 'string' || token.length !== 43) return null;
        const s = this.sessions.get(token);
        if (!s) return null;
        if (s.expiresAt <= now) {
            this.sessions.delete(token);
            return null;
        }
        return { token, account: s.account };
    }

    delete(token) {
        this.sessions.delete(token);
    }

    prune(now = Date.now()) {
        for (const [t, s] of this.sessions) if (s.expiresAt <= now) this.sessions.delete(t);
    }
}

function parseCookies(header) {
    const out = Object.create(null);
    if (typeof header !== 'string') return out;
    for (const part of header.split(';')) {
        const eq = part.indexOf('=');
        if (eq < 0) continue;
        const k = part.slice(0, eq).trim();
        if (k && !(k in out)) out[k] = part.slice(eq + 1).trim();
    }
    return out;
}

module.exports = {
    ACCOUNT_RE,
    PASSWORD_MIN,
    PASSWORD_MAX,
    canonicalAccount,
    validPassword,
    hashPassword,
    verifyPassword,
    verifyDummy,
    AccountStore,
    RateLimiter,
    RecentLogins,
    Semaphore,
    SessionStore,
    ipKey,
    parseCookies,
};
