'use strict';
// MU Online multiplayer gateway: one Node process that runs the GameServer
// wasm (gateway/dist/muserver-node.*), serves web/ over HTTP, authenticates
// players and bridges each browser WebSocket to a GameServer player index.
// See docs/MULTIPLAYER.md.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');

const { AccessError, AccessVerifier, accessConfigFromEnv, normalizeEmail } = require('./lib/access.cjs');
const { parseAssetBaseUrl, assetUrl, assetId, isSidecar } = require('./lib/asset.cjs');
const auth = require('./lib/auth.cjs');
const { FrameSplitter, MAX_CLIENT_FRAME } = require('./lib/framing.cjs');
const { Game } = require('./lib/game.cjs');
const { IdentityStore } = require('./lib/identity.cjs');
const { pruneLogs } = require('./lib/logs.cjs');
const { resolvePath, statInside, sendFile } = require('./lib/static.cjs');

const GATEWAY_DIR = __dirname;
const REPO_DIR = path.resolve(GATEWAY_DIR, '..');
const WEB_DIR = path.join(REPO_DIR, 'web');
const PUBLIC_DIR = path.join(GATEWAY_DIR, 'public');
const DIST_DIR = path.join(GATEWAY_DIR, 'dist');

// ── Configuration ─────────────────────────────────────────────────────────

function envBool(name, def) {
    const v = process.env[name];
    if (v === undefined || v === '') return def;
    if (/^(1|true|yes|on)$/i.test(v)) return true;
    if (/^(0|false|no|off)$/i.test(v)) return false;
    throw new Error(`${name} must be true or false, got '${v}'`);
}

function envInt(name, def, min, max) {
    const v = process.env[name];
    if (v === undefined || v === '') return def;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer in ${min}..${max}, got '${v}'`);
    return n;
}

function loadConfig() {
    return {
        port: envInt('PORT', 8080, 0, 65535),
        host: process.env.HOST || '0.0.0.0',
        dataDir: path.resolve(process.env.MU_DATA_DIR || path.join(REPO_DIR, 'src', 'server', 'Data')),
        saveDir: path.resolve(process.env.MU_SAVE_DIR || path.join(GATEWAY_DIR, 'saves')),
        logDir: path.resolve(process.env.MU_LOG_DIR || path.join(GATEWAY_DIR, 'logs')),
        difficulty: envInt('MU_DIFFICULTY', 0, 0, 5),
        // 0: the difficulty preset's experience rate. Else replaces it (normal
        // and Blood Castle / Devil Square); drops, monsters, resets stay.
        expRate: envInt('MU_EXP_RATE', 0, 0, 100000),
        allowRegister: envBool('MU_ALLOW_REGISTER', true),
        maxPlayers: envInt('MU_MAX_PLAYERS', 20, 1, 100), // StartUp.dat allows 100 users
        // WebSocket ping + text keepalive period. Undocumented: only the e2e tests
        // shorten it. web/app.js closes a socket silent for HALF_OPEN_MS (45 s), so
        // it must stay well below that.
        heartbeatMs: envInt('MU_HEARTBEAT_MS', 20000, 100, 20000),
        logDays: envInt('MU_LOG_DAYS', 14, 1, 3650),
        // Behind cloudflared every request comes from 127.0.0.1: trust
        // CF-Connecting-IP / X-Forwarded-* only when this is set.
        trustProxy: envBool('MU_TRUST_PROXY', false),
        // Empty: the page loads web/shell_login.data from this server. Set: from
        // <url>/assets/<sha256>/shell_login.data (lib/asset.cjs), the gateway copy as fallback.
        assetBaseUrl: parseAssetBaseUrl(process.env.MU_ASSET_BASE_URL),
        // Cloudflare Access mode (lib/access.cjs) when MU_ACCESS_TEAM_DOMAIN and
        // MU_ACCESS_AUD are set: the Access login is the only login. null: password mode.
        access: accessConfigFromEnv(process.env),
    };
}

// ── Limits ────────────────────────────────────────────────────────────────

const SESSION_COOKIE = 'mu_session';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_BODY_BYTES = 4096;
const WS_MAX_PAYLOAD = 64 * 1024;          // client messages are re-framed into <= 2047-byte frames
const WS_MAX_BUFFERED = 8 * 1024 * 1024;   // a client this far behind is dropped
// Text frame sent with every heartbeat ping. Browsers answer pings themselves
// and never show them to the page, so web/app.js needs real messages to notice
// a half-open connection; it ignores text frames (the game stream is binary).
const KEEPALIVE_TEXT = 'k';
const FRAME_RATE = 200;                    // client frames per second (sustained)
const FRAME_BURST = 1000;
const SCRYPT_RUNNING = 2;                  // concurrent password hashes (libuv threadpool has 4 threads)
const SCRYPT_QUEUED = 16;                  // waiting logins beyond that get 503
const LARGE_ASSET_RE = /\.(data|wasm)$/i;  // only sent to logged-in users (shell_login.data is 220 MB)

const CLOSE = {
    LOGGED_OUT: [4000, 'Logged out'],
    REPLACED: [4001, 'Logged in from another window'],
    FULL: [4002, 'Server is full'],
    SERVER: [4003, 'Disconnected by the server'],
    PROTOCOL: [4008, 'Protocol error'],
    FLOOD: [4009, 'Too many packets'],
    SHUTDOWN: [1001, 'Server is shutting down'],
};

// ── Helpers ───────────────────────────────────────────────────────────────

function log(...args) {
    console.log(new Date().toISOString(), ...args);
}

// "1h02m03s" / "4m05s" / "6s".
function formatDuration(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h) return `${h}h${String(m).padStart(2, '0')}m${String(sec).padStart(2, '0')}s`;
    if (m) return `${m}m${String(sec).padStart(2, '0')}s`;
    return `${sec}s`;
}

function clientIp(cfg, req) {
    if (cfg.trustProxy) {
        const cf = req.headers['cf-connecting-ip'];
        if (typeof cf === 'string' && cf.trim()) return cf.trim();
        const xff = req.headers['x-forwarded-for'];
        if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
    }
    return String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

// The asset version the deployed web/ uses (sw.js CACHE_VERSION, also the
// ?v= / ?t= value in index.html). Only URLs with this exact value are cached long.
function readCacheVersion() {
    try {
        const m = /const CACHE_VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(WEB_DIR, 'sw.js'), 'utf8'));
        return m ? m[1] : null;
    } catch {
        return null;
    }
}

function isHttps(req) {
    // Trusting the header can only add the Secure flag, which is never weaker.
    return !!req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function originMatchesHost(cfg, req) {
    const origin = req.headers.origin;
    if (typeof origin !== 'string') return false;
    let host;
    try {
        host = new URL(origin).host;
    } catch {
        return false;
    }
    if (host === req.headers.host) return true;
    return cfg.trustProxy && host === req.headers['x-forwarded-host'];
}

function sendJson(res, status, body, extraHeaders = {}) {
    const data = JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(data),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...extraHeaders,
    });
    res.end(data);
}

function sendText(res, status, text, extraHeaders = {}) {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
    res.end(text);
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const type = String(req.headers['content-type'] || '');
        if (!/^application\/json\b/i.test(type)) {
            reject(Object.assign(new Error('Content-Type must be application/json'), { status: 415 }));
            return;
        }
        let size = 0;
        const chunks = [];
        req.on('data', (c) => {
            size += c.length;
            if (size > MAX_BODY_BYTES) {
                reject(Object.assign(new Error('Request body too large'), { status: 413 }));
                req.destroy();
                return;
            }
            chunks.push(c);
        });
        req.on('end', () => {
            try {
                const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
                resolve(v);
            } catch {
                reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
            }
        });
        req.on('error', reject);
    });
}

// Creates `dir` if needed and checks this process can write to it. Under Docker
// the usual cause of a failure is a ./data folder created by root.
function ensureWritableDir(name, dir) {
    try {
        fs.mkdirSync(dir, { recursive: true });
        fs.accessSync(dir, fs.constants.W_OK);
    } catch (e) {
        const uid = typeof process.getuid === 'function' ? process.getuid() : '?';
        throw Object.assign(new Error(`${name} ${dir} is not writable by uid ${uid} (${e.code || e.message}). ` +
            'Make that user own it, for example: sudo chown -R 1000:1000 ./data (Docker, see docs/DOCKER.md)'), { plain: true });
    }
}

function isLfsPointer(file) {
    try {
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(64);
        const n = fs.readSync(fd, buf, 0, 64, 0);
        fs.closeSync(fd);
        return buf.subarray(0, n).toString('utf8').startsWith('version https://git-lfs.github.com/spec');
    } catch {
        return true;
    }
}

// ── Gateway ───────────────────────────────────────────────────────────────

// `node server.cjs --set-password <account>`: sets (or creates) an account's
// password without opening registration. The password is read from stdin: one
// line when piped, or typed twice without echo on a terminal.
function readSecretLine(prompt) {
    return new Promise((resolve, reject) => {
        const input = process.stdin;
        if (!input.isTTY) {
            let buf = '';
            input.setEncoding('utf8');
            input.on('data', (d) => { buf += d; });
            input.on('end', () => resolve(buf.split(/\r?\n/)[0]));
            input.on('error', reject);
            return;
        }
        process.stderr.write(prompt);
        input.setRawMode(true);
        input.setEncoding('utf8');
        let buf = '';
        const onData = (chunk) => {
            for (const ch of chunk) {
                if (ch === '\r' || ch === '\n' || ch === '\u0004') {
                    input.setRawMode(false);
                    input.pause();
                    input.removeListener('data', onData);
                    process.stderr.write('\n');
                    resolve(buf);
                    return;
                }
                if (ch === '\u0003') {
                    input.setRawMode(false);
                    process.stderr.write('\n');
                    reject(new Error('cancelled'));
                    return;
                }
                if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
                else buf += ch;
            }
        };
        input.on('data', onData);
        input.resume();
    });
}

async function setPasswordCli(name) {
    const cfg = loadConfig();
    ensureWritableDir('MU_SAVE_DIR', cfg.saveDir);
    const account = auth.canonicalAccount(name);
    if (!account) throw new Error('Account must be 1-10 characters: letters, digits or _');
    const password = await readSecretLine(`New password for ${account}: `);
    if (process.stdin.isTTY && (await readSecretLine('Repeat it: ')) !== password) throw new Error('The passwords do not match');
    if (!auth.validPassword(password)) throw new Error(`Password must be ${auth.PASSWORD_MIN}-${auth.PASSWORD_MAX} characters`);
    const accounts = new auth.AccountStore(path.join(cfg.saveDir, 'auth'));
    accounts.init();
    const created = await accounts.setPassword(account, password);
    console.log(`${created ? 'Created' : 'Updated'} account ${account} in ${accounts.dir}. ` +
        'Sessions already open for it stay valid until the gateway restarts.');
}

// `node server.cjs --link-identity <email> <account>` (Access mode): links a
// Cloudflare Access email to a game account, existing accounts included. The
// first-visit page only accepts unused names, so this is how an existing
// account (with its characters) gets its owner's email.
async function linkIdentityCli(email, name) {
    const cfg = loadConfig();
    ensureWritableDir('MU_SAVE_DIR', cfg.saveDir);
    if (typeof email !== 'string' || typeof name !== 'string') throw new Error('usage: --link-identity <email> <account>');
    const identities = new IdentityStore(cfg.saveDir);
    identities.init();
    const { account, previous } = await identities.link(email, name);
    const hasData = fs.readdirSync(cfg.saveDir).some((f) => f.toLowerCase() === `account_${account}.dat`);
    console.log(`Linked ${normalizeEmail(email)} to account ${account}` +
        (previous ? ` (it was linked to ${previous})` : '') +
        (hasData ? ' (existing game data).' : ' (no game data yet).') +
        (cfg.access ? '' : ' MU_ACCESS_TEAM_DOMAIN/MU_ACCESS_AUD are not set here: links are only used in Cloudflare Access mode.'));
}

async function main() {
    const cfg = loadConfig();
    ensureWritableDir('MU_SAVE_DIR', cfg.saveDir);
    ensureWritableDir('MU_LOG_DIR', cfg.logDir);
    if (!fs.statSync(cfg.dataDir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`MU_DATA_DIR ${cfg.dataDir} is not a directory`);
    const packFile = path.join(WEB_DIR, 'shell_login.data');
    const packMissing = isLfsPointer(packFile);
    if (packMissing) {
        log('[http] WARNING: web/shell_login.data is missing or a Git LFS pointer; run node web/fetch-assets.cjs');
    }
    // MU_ASSET_BASE_URL: the URL needs the pack's sha256. Started here, awaited
    // before listening, so hashing (no sidecar file) overlaps the GameServer startup.
    // MU_EXP_RATE: the page shows this rate instead of the preset's in the realm badge and Info.
    const expConfig = cfg.expRate > 0 ? { expRate: cfg.expRate } : null;
    let packConfig = null; // { assetUrl, assetSize } for window.MU_GATEWAY
    let packPending = Promise.resolve(null);
    if (cfg.assetBaseUrl && packMissing) {
        log('[http] WARNING: MU_ASSET_BASE_URL is not used while web/shell_login.data is not the real file');
    } else if (cfg.assetBaseUrl) {
        packPending = assetId(packFile).catch((err) => {
            log(`[http] WARNING: cannot hash web/shell_login.data (${err.message}); MU_ASSET_BASE_URL is not used`);
            return null;
        });
    }

    const cacheVersion = readCacheVersion();
    if (!cacheVersion) log('[http] WARNING: no CACHE_VERSION in web/sw.js; versioned URLs are not cached long');
    const indexFile = fs.realpathSync(path.join(WEB_DIR, 'index.html'));

    // GameServer file logs: delete days older than MU_LOG_DAYS (each daily file is
    // also capped in size by the GameServer, see gateway/SERVER.md).
    const pruneOldLogs = () => {
        const n = pruneLogs(cfg.logDir, cfg.logDays);
        if (n) log(`[logs] deleted ${n} log file(s) older than ${cfg.logDays} days`);
    };
    pruneOldLogs();
    setInterval(pruneOldLogs, 24 * 3600 * 1000).unref();

    const accounts = new auth.AccountStore(path.join(cfg.saveDir, 'auth'));
    accounts.init();
    const sessions = new auth.SessionStore({ ttlMs: SESSION_TTL_MS });
    // Login limits. Every attempt is counted before any scrypt work and refunded
    // when it succeeds, so parallel requests cannot all pass a check.
    // IP keys are auth.ipKey(ip): IPv6 is limited per /64.
    const loginByIp = new auth.RateLimiter({ limit: 30, windowMs: 60 * 1000, evictBlocked: true });              // every attempt
    const failByIp = new auth.RateLimiter({ limit: 10, windowMs: 15 * 60 * 1000 });
    const failByAccountIp = new auth.RateLimiter({ limit: 5, windowMs: 15 * 60 * 1000 });    // `${account}|${ipKey}`
    // Backstop across IPs; high, so a stranger cannot lock the owner out cheaply.
    // IP keys that logged in to the account within the session TTL skip it.
    const failByAccount = new auth.RateLimiter({ limit: 100, windowMs: 60 * 60 * 1000 });
    // shortcut: in memory only, so it resets on restart (the owner then waits out
    // the backstop like anyone else); Cloudflare Access is the real outer gate.
    const recentLogins = new auth.RecentLogins({ ttlMs: SESSION_TTL_MS });
    const registerByIp = new auth.RateLimiter({ limit: 5, windowMs: 60 * 60 * 1000 });
    const loginsInFlight = new Set(); // `ip:<ipKey>` and `account:<name>`: one login at a time each
    const scryptGate = new auth.Semaphore({ max: SCRYPT_RUNNING, maxQueue: SCRYPT_QUEUED });
    // Each new socket ends the account's previous session (a save): bound reconnect storms.
    const connectByAccount = new auth.RateLimiter({ limit: 20, windowMs: 60 * 1000 });

    // Cloudflare Access mode: every request but /healthz must carry a valid
    // Access token; its email maps to the game account (lib/identity.cjs).
    const access = cfg.access;
    const verifier = access ? new AccessVerifier({ ...access, log }) : null;
    const identities = access ? new IdentityStore(cfg.saveDir) : null;
    if (identities) identities.init();

    let shuttingDown = false;
    let fatalStarted = false;
    let server = null;
    const conns = new Set();
    const byAccount = new Map(); // account -> live connection

    function fatal(err) {
        if (fatalStarted) return;
        fatalStarted = true;
        log('[fatal]', err && err.stack ? err.stack : err);
        // Skipped when the module itself faulted (its state may be half-updated).
        const saved = game.emergencySave();
        log(`[fatal] emergency SaveAll: ${saved}`);
        process.exit(1);
    }

    const game = new Game({
        distDir: DIST_DIR,
        dataDir: cfg.dataDir,
        saveDir: cfg.saveDir,
        logDir: cfg.logDir,
        difficulty: cfg.difficulty,
        expRate: cfg.expRate,
        log,
        onFatal: fatal,
    });
    process.on('uncaughtException', fatal);
    process.on('unhandledRejection', fatal);
    await game.start();
    game.startTicking();

    // ── HTTP ──────────────────────────────────────────────────────────────

    function sessionOf(req) {
        return sessions.get(auth.parseCookies(req.headers.cookie)[SESSION_COOKIE]);
    }

    function sessionCookie(req, token, maxAgeSec) {
        return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${isHttps(req) ? '; Secure' : ''}`;
    }

    function redirect(res, location, status = 302) {
        res.writeHead(status, { Location: location, 'Cache-Control': 'no-store' });
        res.end();
    }

    async function serveIndex(req, res, account) {
        const html = await fs.promises.readFile(path.join(WEB_DIR, 'index.html'), 'utf8');
        const config = JSON.stringify({ ws: '/ws', difficulty: cfg.difficulty, ...expConfig, account, ...packConfig }).replace(/</g, '\\u003c');
        // Gateway mode: app.js reads window.MU_GATEWAY; the solo save buttons do not apply.
        const inject = `<script>window.MU_GATEWAY=${config};</script>` +
            '<style>#muBtnSave,#muBtnImport,#muBtnExport{display:none!important}</style>';
        const m = /<head[^>]*>/i.exec(html);
        if (!m) throw new Error('web/index.html has no <head>');
        const body = Buffer.from(html.slice(0, m.index + m[0].length) + inject + html.slice(m.index + m[0].length));
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': body.length,
            // Per-user and auth-dependent: never cache (sw.js honours no-store too).
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
        });
        res.end(req.method === 'HEAD' ? undefined : body);
    }

    async function servePublic(req, res, name) {
        const file = path.join(PUBLIC_DIR, name);
        const st = await fs.promises.stat(file);
        res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
        res.setHeader('Referrer-Policy', 'same-origin');
        sendFile(req, res, file, st, 'no-store');
    }

    async function handleLogin(req, res) {
        if (req.headers.origin !== undefined && !originMatchesHost(cfg, req)) {
            sendJson(res, 403, { error: 'Bad origin' });
            return;
        }
        const ip = clientIp(cfg, req);
        const ipk = auth.ipKey(ip);
        // `code` lets login.js tell the cases apart; Retry-After says how long to wait.
        const tooMany = (ms, code = 'rate_limited', error = 'Too many attempts, try again later') =>
            sendJson(res, 429, { error, code }, { 'Retry-After': String(Math.max(1, Math.ceil(ms / 1000))) });
        const inFlight = () => tooMany(1000, 'login_in_progress', 'Another login is in progress, try again in a moment');
        const busy = () => sendJson(res, 503, { error: 'Server busy, try again in a moment', code: 'busy' }, { 'Retry-After': '2' });
        if (!scryptGate.hasRoom()) return busy();
        const wait = Math.max(loginByIp.retryAfter(ipk), failByIp.retryAfter(ipk));
        if (wait) return tooMany(wait);
        const ipSlot = `ip:${ipk}`;
        if (loginsInFlight.has(ipSlot)) return inFlight();
        loginByIp.hit(ipk);
        loginsInFlight.add(ipSlot);
        let accountSlot = null;
        try {
            const body = await readJsonBody(req);
            const account = auth.canonicalAccount(body.account);
            if (!account) {
                sendJson(res, 400, { error: 'Account must be 1-10 characters: letters, digits or _' });
                return;
            }
            if (!auth.validPassword(body.password)) {
                sendJson(res, 400, { error: `Password must be ${auth.PASSWORD_MIN}-${auth.PASSWORD_MAX} characters` });
                return;
            }
            const accountIp = `${account}|${ipk}`;
            const knownIp = recentLogins.has(account, ipk); // skips the per-account backstop
            const blocked = Math.max(failByIp.retryAfter(ipk), failByAccountIp.retryAfter(accountIp),
                knownIp ? 0 : failByAccount.retryAfter(account));
            if (blocked) return tooMany(blocked);
            if (loginsInFlight.has(`account:${account}`)) return inFlight();
            const slot = scryptGate.tryAcquire();
            if (!slot) return busy();

            // Count the attempt as a failure now; a success below refunds it.
            accountSlot = `account:${account}`;
            loginsInFlight.add(accountSlot);
            failByIp.hit(ipk);
            failByAccountIp.hit(accountIp);
            if (!knownIp) failByAccount.hit(account);
            const refund = () => {
                failByIp.unhit(ipk);
                failByAccountIp.unhit(accountIp);
                if (!knownIp) failByAccount.unhit(account);
            };
            const release = await slot;
            let registered = false;
            let ok = false;
            try {
                let rec = await accounts.get(account);
                if (!rec && cfg.allowRegister) {
                    const regWait = registerByIp.retryAfter(ipk);
                    if (regWait) {
                        refund(); // refused before any password work: not a failed login
                        return tooMany(regWait, 'register_limit', 'Too many new accounts from this address, try again later');
                    }
                    registerByIp.hit(ipk);
                    registered = await accounts.create(account, body.password);
                    if (registered) {
                        log(`[auth] registered account ${account} from ${ip}`);
                        ok = true;
                    } else {
                        registerByIp.unhit(ipk);
                        rec = await accounts.get(account); // registered concurrently
                    }
                }
                if (!ok) ok = rec ? await auth.verifyPassword(body.password, rec) : await auth.verifyDummy(body.password);
            } finally {
                release();
            }
            if (!ok) {
                log(`[auth] failed login for ${account} from ${ip}`);
                sendJson(res, 401, { error: 'Wrong account or password' });
                return;
            }
            failByIp.unhit(ipk);
            failByAccountIp.reset(accountIp);
            if (!knownIp) failByAccount.unhit(account);
            recentLogins.add(account, ipk);
            const token = sessions.create(account);
            sendJson(res, 200, { ok: true, account, registered }, { 'Set-Cookie': sessionCookie(req, token, SESSION_TTL_MS / 1000) });
        } finally {
            loginsInFlight.delete(ipSlot);
            if (accountSlot) loginsInFlight.delete(accountSlot);
        }
    }

    function handleLogout(req, res) {
        if (req.headers.origin !== undefined && !originMatchesHost(cfg, req)) {
            sendJson(res, 403, { error: 'Bad origin' });
            return;
        }
        const session = sessionOf(req);
        if (session) {
            sessions.delete(session.token);
            for (const c of conns) if (c.token === session.token) kick(c, CLOSE.LOGGED_OUT);
        }
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
    }

    // ── Cloudflare Access mode ───────────────────────────────────────────

    // Failed token checks are logged at most once per 10 s (no emails: a
    // failed check has none to trust).
    let accessLogAt = 0;
    let accessLogSkipped = 0;
    function noteAccessFailure(req, err) {
        const now = Date.now();
        if (now - accessLogAt < 10000) {
            accessLogSkipped++;
            return;
        }
        log(`[access] refused ${req.method} ${String(req.url).slice(0, 80)} from ${clientIp(cfg, req)}: ${err.message}` +
            (accessLogSkipped ? ` (${accessLogSkipped} more refused since the last line)` : ''));
        accessLogAt = now;
        accessLogSkipped = 0;
    }

    // The request's verified identity: { email, account } (account null until
    // the player chose one). Rejects with an AccessError (401/403/503).
    async function accessIdentity(req) {
        const { email } = await verifier.verifyRequest(req);
        return { email, account: await identities.accountFor(email) };
    }

    async function handleChooseAccount(req, res, id) {
        if (req.headers.origin !== undefined && !originMatchesHost(cfg, req)) return sendJson(res, 403, { error: 'Bad origin' });
        if (id.account) return sendJson(res, 409, { error: 'You already have a game account', code: 'linked', account: id.account });
        const body = await readJsonBody(req);
        const account = auth.canonicalAccount(body.account);
        if (!account) return sendJson(res, 400, { error: 'Account must be 1-10 characters: letters, digits or _', code: 'invalid' });
        const r = await identities.claim(id.email, account);
        if (r.ok) {
            log(`[access] new account ${account} linked to an Access identity from ${clientIp(cfg, req)}`);
            return sendJson(res, 200, { ok: true, account });
        }
        if (r.code === 'taken') return sendJson(res, 409, { error: 'That account name is taken, choose another one', code: 'taken' });
        return sendJson(res, 409, { error: 'You already have a game account', code: 'linked' });
    }

    async function handleAccessRequest(req, res, url) {
        let id;
        try {
            id = await accessIdentity(req);
        } catch (err) {
            if (!(err instanceof AccessError)) throw err;
            noteAccessFailure(req, err);
            const error = err.status === 401 ? 'Cloudflare Access login required' :
                err.status === 503 ? 'Login service unavailable, try again in a moment' : 'Invalid Cloudflare Access token';
            return sendJson(res, err.status, { error }, err.status === 503 ? { 'Retry-After': '30' } : {});
        }
        const p = url.pathname;
        const method = req.method;
        if (p === '/api/session' && method === 'GET') {
            // 401 without an account: app.js then goes to /login.html, which leads to the account choice.
            return id.account ? sendJson(res, 200, { account: id.account, email: id.email }) :
                sendJson(res, 401, { error: 'No game account chosen yet', email: id.email });
        }
        if (p === '/api/account' && method === 'POST') return handleChooseAccount(req, res, id);
        if (p === '/api/logout' && (method === 'GET' || method === 'POST')) {
            // Access ends its own session at /cdn-cgi/access/logout (answered by Cloudflare).
            // A same-origin POST also ends the account's game session now.
            if (method === 'POST') {
                if (req.headers.origin !== undefined && !originMatchesHost(cfg, req)) return sendJson(res, 403, { error: 'Bad origin' });
                const c = id.account && byAccount.get(id.account);
                if (c) kick(c, CLOSE.LOGGED_OUT);
            }
            return redirect(res, '/cdn-cgi/access/logout', 303);
        }
        // No password login, registration or gateway session in this mode.
        if (p.startsWith('/api/') || p === '/ws' || p === '/login.js') return sendJson(res, 404, { error: 'Not found' });
        if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
        if (p === '/login.html') return redirect(res, '/');
        if (p === '/account.html' || p === '/account.js') {
            if (id.account && p === '/account.html') return redirect(res, '/');
            return servePublic(req, res, p.slice(1));
        }
        const indexPage = () => (id.account ? serveIndex(req, res, id.account) : redirect(res, '/account.html'));
        // A valid Access token is the login: every file, the large assets included.
        return serveStatic(req, res, url, indexPage, true);
    }

    async function handleRequest(req, res) {
        const url = new URL(req.url, 'http://gateway.invalid');
        const p = url.pathname;
        const method = req.method;

        // Liveness for Docker/monitoring: no auth, nothing but up or down.
        if (p === '/healthz' && (method === 'GET' || method === 'HEAD')) {
            const ok = !shuttingDown && game.healthy();
            return sendJson(res, ok ? 200 : 503, { ok });
        }
        if (access) return handleAccessRequest(req, res, url);
        if (p === '/api/login' && method === 'POST') return handleLogin(req, res);
        if (p === '/api/logout' && method === 'POST') return handleLogout(req, res);
        if (p === '/api/session' && method === 'GET') {
            const s = sessionOf(req);
            return s ? sendJson(res, 200, { account: s.account }) : sendJson(res, 401, { error: 'Not logged in' });
        }
        if (p.startsWith('/api/') || p === '/ws') return sendJson(res, 404, { error: 'Not found' });
        if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });

        if (p === '/login.html' || p === '/login.js') return servePublic(req, res, p.slice(1));
        const session = sessionOf(req);
        const indexPage = () => (session ? serveIndex(req, res, session.account) : redirect(res, '/login.html'));
        // The large game assets only go to logged-in players (the service worker
        // and the game page fetch them same-origin, with the session cookie).
        return serveStatic(req, res, url, indexPage, !!session);
    }

    // web/ files. indexPage() answers every spelling of /index.html; the large
    // assets (.data/.wasm) are only sent when largeAllowed.
    async function serveStatic(req, res, url, indexPage, largeAllowed) {
        const p = url.pathname;
        if (p === '/' || p === '/index.html') return indexPage();
        const file = resolvePath(WEB_DIR, p);
        const found = file && (await statInside(WEB_DIR, file));
        if (!found) return sendText(res, 404, '404 Not Found');
        // web/shell_login.data.sha256 (Docker image) is for the gateway only.
        if (isSidecar(found.file)) return sendText(res, 404, '404 Not Found');
        // Other spellings of /index.html (/index.html/, /%69ndex.html): same rules, never raw.
        if (found.file === indexFile) return indexPage();
        if (LARGE_ASSET_RE.test(found.file) && !largeAllowed) return sendText(res, 401, 'Login required');
        // URLs carrying the current version (?v= / ?t=, bumped on every deploy) may
        // be cached by browsers and Cloudflare; anything else revalidates with ETag,
        // so a random query string cannot get a long-lived copy.
        const v = url.searchParams.get('v') ?? url.searchParams.get('t');
        const current = cacheVersion !== null && v === cacheVersion;
        sendFile(req, res, found.file, found.stat, current ? 'public, max-age=604800' : 'no-cache');
    }

    server = http.createServer((req, res) => {
        handleRequest(req, res).catch((err) => {
            if (err && err.status) {
                if (!res.headersSent) sendJson(res, err.status, { error: err.message });
                return;
            }
            log('[http] error', req.method, req.url, err && err.stack ? err.stack : err);
            if (!res.headersSent) sendText(res, 500, 'Internal Server Error');
            else res.destroy();
        });
    });
    server.on('clientError', (err, socket) => socket.destroy());
    server.headersTimeout = 20000;
    server.requestTimeout = 0; // the 220 MB download can take a long time

    // ── WebSocket ─────────────────────────────────────────────────────────

    const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD, perMessageDeflate: false });

    function rejectUpgrade(socket, status, text) {
        socket.once('finish', () => socket.destroy());
        socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${text.length}\r\n\r\n${text}`);
    }

    function liveCount() {
        let n = 0;
        for (const c of conns) if (c.index >= 0) n++;
        return n;
    }

    // Ends a connection with a close code: the GameServer session first
    // (saves the character), then the socket via onServerDisconnect.
    function kick(conn, [code, reason]) {
        log(`[ws] ${conn.account}: closing with ${code} (${reason})` +
            (conn.closeWith && conn.closeWith[0] !== code ? `; already closing with ${conn.closeWith[0]}` : ''));
        if (!conn.closeWith) conn.closeWith = [code, reason];
        if (conn.index >= 0) game.disconnect(conn);
        else closeSocket(conn);
    }

    function closeSocket(conn) {
        const [code, reason] = conn.closeWith || CLOSE.SERVER;
        if (conn.ws.readyState === WebSocket.OPEN || conn.ws.readyState === WebSocket.CONNECTING) conn.ws.close(code, reason);
    }

    server.on('upgrade', (req, socket, head) => {
        socket.on('error', () => {});
        let pathname;
        try {
            pathname = new URL(req.url, 'http://gateway.invalid').pathname;
        } catch {
            return rejectUpgrade(socket, 400, 'Bad Request');
        }
        if (pathname !== '/ws') return rejectUpgrade(socket, 404, 'Not Found');
        if (shuttingDown) return rejectUpgrade(socket, 503, 'Service Unavailable');
        if (!originMatchesHost(cfg, req)) return rejectUpgrade(socket, 403, 'Forbidden');
        if (access) {
            accessIdentity(req).then((id) => {
                if (!id.account) return rejectUpgrade(socket, 403, 'Forbidden'); // no game account chosen yet
                admitUpgrade(req, socket, head, { account: id.account, token: null });
            }, (err) => {
                if (!(err instanceof AccessError)) {
                    log('[ws] upgrade error', err && err.stack ? err.stack : err);
                    return rejectUpgrade(socket, 500, 'Internal Server Error');
                }
                noteAccessFailure(req, err);
                rejectUpgrade(socket, err.status, http.STATUS_CODES[err.status]);
            });
            return;
        }
        const session = sessionOf(req);
        if (!session) return rejectUpgrade(socket, 401, 'Unauthorized');
        admitUpgrade(req, socket, head, session);
    });

    function admitUpgrade(req, socket, head, session) {
        if (socket.destroyed) return;
        if (shuttingDown) return rejectUpgrade(socket, 503, 'Service Unavailable');
        if (connectByAccount.retryAfter(session.account)) return rejectUpgrade(socket, 429, 'Too Many Requests');
        connectByAccount.hit(session.account);
        const replacing = byAccount.has(session.account) ? 1 : 0;
        if (liveCount() - replacing >= cfg.maxPlayers) return rejectUpgrade(socket, 503, 'Server Full');
        wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, req, session));
    }

    function onConnection(ws, req, session) {
        const conn = {
            ws,
            account: session.account,
            token: session.token,
            ip: clientIp(cfg, req),
            index: -1,
            out: [],
            alive: true,
            closeWith: null,     // [code, reason]: the gateway ended the connection (kick, full, shutdown)
            serverEnded: false,  // the GameServer closed the session on its own (CloseClient)
            dropped: null,       // why the gateway terminated the socket without a close frame
            startedAt: Date.now(),
            gameIndex: -1,       // the GameServer index this socket got, if any
            splitter: new FrameSplitter(MAX_CLIENT_FRAME),
            tokens: FRAME_BURST,
            lastRefill: Date.now(),
            write(buf) {
                if (ws.readyState !== WebSocket.OPEN) return;
                if (ws.bufferedAmount > WS_MAX_BUFFERED) {
                    log(`[ws] ${conn.account}: client too slow, dropping`);
                    conn.dropped = 'client too slow';
                    ws.terminate();
                    return;
                }
                ws.send(buf, { binary: true });
            },
            onServerDisconnect() {
                if (!conn.closeWith && ws.readyState === WebSocket.OPEN) conn.serverEnded = true;
                closeSocket(conn);
            },
        };
        conns.add(conn);

        ws.on('close', (code, reasonBuf) => {
            // Who ended it: the gateway (kick, full, shutdown, no pong, too slow),
            // the GameServer (CloseClient: reaches the browser as 4003) or the
            // peer (the browser, a proxy or the network: usually 1000/1001/1005/1006).
            // Decided before game.disconnect below, whose callback ends the session.
            const by = conn.closeWith ? 'gateway' : conn.dropped ? `gateway (${conn.dropped})` :
                conn.serverEnded ? 'gameserver' : 'peer';
            const liveAtClose = conn.index >= 0;
            conns.delete(conn);
            if (byAccount.get(conn.account) === conn) byAccount.delete(conn.account);
            if (!shuttingDown && conn.index >= 0) game.disconnect(conn);
            const reason = String(reasonBuf || '').replace(/[^\x20-\x7e]/g, '?').slice(0, 80);
            const session = liveAtClose ? 'live' : conn.gameIndex >= 0 ? 'already ended' : 'never started';
            log(`[ws] ${conn.account} disconnected: code ${code}${reason ? ` (${reason})` : ''}, by ${by}, ` +
                `game session ${session}, connected ${formatDuration(Date.now() - conn.startedAt)} ` +
                `(${conns.size} connected)`);
        });
        ws.on('error', (err) => log(`[ws] ${conn.account} socket error: ${err.message}`));
        ws.on('pong', () => { conn.alive = true; });

        // One session per account: end the old one first. DisconnectPlayer
        // saves the character synchronously, so the new login sees fresh data.
        const old = byAccount.get(conn.account);
        if (old) {
            log(`[ws] ${conn.account} connected again: closing the previous session`);
            kick(old, CLOSE.REPLACED);
        }
        byAccount.set(conn.account, conn);

        const index = game.connect(conn, conn.ip, conn.account);
        if (index < 0) {
            conn.closeWith = CLOSE.FULL;
            closeSocket(conn);
            return;
        }
        conn.gameIndex = index;
        log(`[ws] ${conn.account} connected from ${conn.ip} as index ${index} (${conns.size} connected)`);

        ws.on('message', (data, isBinary) => {
            // Nothing reaches the GameServer once the gateway or this socket is closing
            // (ws still emits messages in CLOSING; the final saves are already done).
            if (shuttingDown || conn.index < 0 || ws.readyState !== WebSocket.OPEN) return;
            if (!isBinary) {
                log(`[ws] ${conn.account}: text message`);
                return kick(conn, CLOSE.PROTOCOL);
            }
            let frames;
            try {
                frames = conn.splitter.push(data);
            } catch (e) {
                log(`[ws] ${conn.account}: ${e.message}`);
                return kick(conn, CLOSE.PROTOCOL);
            }
            const now = Date.now();
            conn.tokens = Math.min(FRAME_BURST, conn.tokens + ((now - conn.lastRefill) * FRAME_RATE) / 1000);
            conn.lastRefill = now;
            conn.tokens -= frames.length;
            if (conn.tokens < 0) {
                log(`[ws] ${conn.account}: packet flood`);
                return kick(conn, CLOSE.FLOOD);
            }
            for (const frame of frames) {
                if (conn.index < 0) return; // the server closed the session
                if (!game.receive(conn, frame)) {
                    log(`[ws] ${conn.account}: frame rejected by the server`);
                    return kick(conn, CLOSE.PROTOCOL);
                }
            }
        });
    }

    const heartbeat = setInterval(() => {
        for (const conn of conns) {
            if (!conn.alive) {
                log(`[ws] ${conn.account}: no pong, terminating`);
                conn.dropped = 'no pong';
                conn.ws.terminate();
                continue;
            }
            conn.alive = false;
            if (conn.ws.readyState === WebSocket.OPEN) {
                conn.ws.ping();
                conn.ws.send(KEEPALIVE_TEXT);
            }
        }
    }, cfg.heartbeatMs);

    const housekeeping = setInterval(() => {
        sessions.prune();
        for (const l of [loginByIp, failByIp, failByAccountIp, failByAccount, registerByIp, connectByAccount]) l.prune();
    }, 60000);
    housekeeping.unref();

    // ── Shutdown ──────────────────────────────────────────────────────────

    function shutdown(signal) {
        if (shuttingDown) return;
        shuttingDown = true;
        log(`[gateway] ${signal}: shutting down`);
        clearInterval(heartbeat);
        game.stopTicking();
        server.close();
        // End every session the normal way (CharacterGameClose: cancels open
        // trades, then saves); the disconnect callback closes each socket with 1001.
        let closed = 0;
        for (const conn of [...conns]) {
            conn.closeWith = CLOSE.SHUTDOWN;
            if (conn.index >= 0) {
                game.disconnect(conn);
                closed++;
            } else {
                closeSocket(conn);
            }
        }
        // Fallback for any player the disconnects did not end.
        const saved = game.saveAll();
        log(`[gateway] ${closed} session(s) closed and saved; fallback SaveAll: ${saved} character(s)`);
        // Give close frames a moment; saves are already on disk.
        const done = () => process.exit(0);
        const t = setTimeout(done, 1000);
        const check = setInterval(() => {
            if (conns.size === 0) {
                clearTimeout(t);
                clearInterval(check);
                done();
            }
        }, 20);
    }
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));

    if (verifier) {
        // Fetched before listening; on failure every request gets 503 until a
        // later fetch (at most every 30 s, triggered by requests) works.
        await verifier.refresh().then(
            (n) => log(`[access] Cloudflare Access mode: ${n} signing key(s) from ${verifier.certsUrl}`),
            (err) => log(`[access] WARNING: cannot fetch the signing keys (${err.message}); requests get 503 until it works`));
    }

    const pack = await packPending;
    if (pack) {
        packConfig = { assetUrl: assetUrl(cfg.assetBaseUrl, pack.sha256), assetSize: pack.size };
        log(`[http] game assets for the page: ${packConfig.assetUrl} (${pack.size} bytes, sha256 from ${pack.source}); fallback: this server`);
    }

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(cfg.port, cfg.host, resolve);
    });
    const addr = server.address();
    const authMode = access ? `login: Cloudflare Access (${access.teamDomain})` : `login: password, register ${cfg.allowRegister ? 'on' : 'off'}`;
    log(`[gateway] listening on http://${cfg.host}:${addr.port}/ (difficulty ${cfg.difficulty}, saves ${cfg.saveDir}, ${authMode})`);
}

if (process.argv[2] === '--set-password') {
    setPasswordCli(process.argv[3]).then(() => process.exit(0), (err) => {
        console.error(`--set-password: ${err.message}`);
        process.exit(1);
    });
} else if (process.argv[2] === '--link-identity') {
    linkIdentityCli(process.argv[3], process.argv[4]).then(() => process.exit(0), (err) => {
        console.error(`--link-identity: ${err.message}`);
        process.exit(1);
    });
} else {
    main().catch((err) => {
        log('[gateway] startup failed:', err && err.plain ? err.message : (err && err.stack) || err);
        process.exit(1);
    });
}
