'use strict';
// End-to-end test: starts the real gateway (node gateway/server.cjs) on a
// random port with temp save/log dirs, logs two accounts in over HTTP, plays
// the real client packet flow over WebSockets and restarts the gateway.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');

const proto = require('./lib/mu-protocol.cjs');
const accessFixture = require('./lib/access-fixture.cjs');
const { FrameSplitter } = require('../lib/framing.cjs');

const GATEWAY = path.resolve(__dirname, '..', 'server.cjs');
const CACHE_VERSION = /const CACHE_VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'sw.js'), 'utf8'))[1];
const DB_CLASS_DK = 16;
const TIMEOUT_MS = 10000;

function startGateway(env) {
    const proc = spawn(process.execPath, [GATEWAY], {
        env: { ...process.env, PORT: '0', HOST: '127.0.0.1', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const gw = { proc, output: '', port: 0 };
    gw.exited = new Promise((resolve) => proc.on('exit', (code, signal) => resolve({ code, signal })));
    gw.ready = new Promise((resolve, reject) => {
        const onData = (d) => {
            gw.output += d.toString();
            const m = /listening on http:\/\/[^:]+:(\d+)\//.exec(gw.output);
            if (m && !gw.port) {
                gw.port = Number(m[1]);
                resolve(gw);
            }
        };
        proc.stdout.on('data', onData);
        proc.stderr.on('data', onData);
        gw.exited.then(({ code }) => reject(new Error(`gateway exited (${code}) before listening:\n${gw.output}`)));
        setTimeout(() => reject(new Error(`gateway did not start:\n${gw.output}`)), 20000).unref();
    });
    gw.stop = async (signal = 'SIGTERM') => {
        proc.kill(signal);
        return gw.exited;
    };
    return gw;
}

// Minimal HTTP client; `rawPath` is sent exactly as given (no normalisation).
function request(port, method, rawPath, { headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: rawPath, headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
        if (body !== undefined) req.write(body);
        req.end();
    });
}

async function login(port, account, password, headers = {}) {
    const res = await request(port, 'POST', '/api/login', {
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}`, ...headers },
        body: JSON.stringify({ account, password }),
    });
    const json = JSON.parse(res.body.toString() || '{}');
    const setCookie = (res.headers['set-cookie'] || [])[0] || '';
    return { status: res.status, headers: res.headers, json, setCookie, cookie: setCookie.split(';')[0] };
}

// A WebSocket game client speaking the real MU client framing.
class Client {
    constructor(port, cookie, { origin, headers: extraHeaders = {} } = {}) {
        this.splitter = new FrameSplitter(0xFFFF); // server frames can exceed 2047 bytes
        this.frames = [];
        this.texts = [];   // text frames: the gateway's heartbeat keepalive (web/app.js ignores them)
        this.waiters = [];
        this.serial = 0;
        const headers = { ...(cookie ? { Cookie: cookie } : {}), ...extraHeaders };
        this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers, origin: origin || `http://127.0.0.1:${port}` });
        this.opened = new Promise((resolve, reject) => {
            this.ws.once('open', resolve);
            this.ws.once('unexpected-response', (req, res) => reject(Object.assign(new Error(`upgrade refused ${res.statusCode}`), { status: res.statusCode })));
            this.ws.once('error', reject);
        });
        this.closed = new Promise((resolve) => this.ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));
        this.ws.on('message', (data, isBinary) => {
            if (!isBinary) {
                this.texts.push(data.toString());
                return;
            }
            for (const f of this.splitter.push(data)) {
                const d = proto.decodeServerFrame(f);
                if (!d) throw new Error('undecodable server frame');
                this.frames.push(d);
            }
            this.waiters = this.waiters.filter((w) => !w.check());
        });
    }

    // Resolves with the first frame (from position `from`) with head/sub.
    waitFor(head, sub, from = 0) {
        return new Promise((resolve, reject) => {
            const w = {
                check: () => {
                    const hit = this.frames.slice(from).find((d) => d.head === head && d.sub === sub);
                    if (hit) { clearTimeout(w.timer); resolve(hit); return true; }
                    return false;
                },
            };
            if (w.check()) return;
            w.timer = setTimeout(() => reject(new Error(`timeout waiting for ${head.toString(16)} ${sub.toString(16)}`)), TIMEOUT_MS);
            this.waiters.push(w);
        });
    }

    sendRaw(bytes) { this.ws.send(Buffer.from(bytes)); }
    c1(plain) { return proto.frameC1(plain); }
    c3(plain) { return proto.frameEncrypted(plain, this.serial++); }

    async request(head, sub, bytes) {
        const from = this.frames.length;
        this.sendRaw(bytes);
        return this.waitFor(head, sub, from);
    }

    text(from = 0) {
        return this.frames.slice(from).map((d) => Buffer.from(d.payload).toString('latin1')).join('\n');
    }
}

// Greeting + login with the client's hard-coded 'solo'/'solo' credentials.
async function enterGame(client) {
    await client.opened;
    const greet = await client.waitFor(0xF1, 0x00);
    assert.equal(greet.payload[4], 1, 'greeting result');
    client.index = (greet.payload[5] << 8) | greet.payload[6];
    const res = await client.request(0xF1, 0x01, client.c3(proto.loginPacket('solo', 'solo')));
    return res.payload[4];
}

async function characterList(client) {
    const r = await client.request(0xF3, 0x00, client.c1(proto.characterListRequest()));
    return { count: r.payload[4], text: Buffer.from(r.payload).toString('latin1') };
}

test('gateway end to end', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-gw-e2e-'));
    const env = {
        MU_DATA_DIR: path.join(tmp, 'Data'),
        MU_SAVE_DIR: path.join(tmp, 'saves'),
        MU_LOG_DIR: path.join(tmp, 'logs'),
        MU_DIFFICULTY: '1',
        MU_EXP_RATE: '300',
    };
    fs.cpSync(path.join(proto.REPO_DIR, 'src', 'server', 'Data'), env.MU_DATA_DIR, { recursive: true });
    let gw = startGateway(env);
    t.after(async () => {
        if (gw.proc.exitCode === null) await gw.stop('SIGKILL');
        fs.rmSync(tmp, { recursive: true, force: true });
    });
    await gw.ready;
    let port = gw.port;
    let alice; let bob; let aliceCookie; let bobCookie;

    await t.test('HTTP: health check', async () => {
        const h = await request(port, 'GET', '/healthz');
        assert.equal(h.status, 200);
        assert.deepEqual(JSON.parse(h.body), { ok: true });
        assert.match(h.headers['cache-control'], /no-store/);
        assert.equal((await request(port, 'HEAD', '/healthz')).status, 200);
        assert.match(gw.output, /GameServer ready: difficulty 1, experience 300x, \d+ monsters/);
        assert.equal((await request(port, 'POST', '/healthz')).status, 405);
    });

    await t.test('HTTP: login page, redirect, static files', async () => {
        const root = await request(port, 'GET', '/');
        assert.equal(root.status, 302);
        assert.equal(root.headers.location, '/login.html');

        const page = await request(port, 'GET', '/login.html');
        assert.equal(page.status, 200);
        assert.match(page.headers['cache-control'], /no-store/);
        assert.ok(page.body.toString().includes('/api/login') || page.body.toString().includes('login.js'));

        const app = await request(port, 'GET', `/app.js?v=${CACHE_VERSION}`);
        assert.equal(app.status, 200);
        assert.match(app.headers['content-type'], /javascript/);
        assert.match(app.headers['cache-control'], /max-age=604800/, 'the current version is cached long');
        assert.ok(app.body.toString().includes('MU_GATEWAY'));
        for (const q of ['?v=x', '?t=random123', '?v=', '']) {
            assert.equal((await request(port, 'GET', `/app.js${q}`)).headers['cache-control'], 'no-cache', `app.js${q} is not cached long`);
        }
        const again = await request(port, 'GET', '/app.js', { headers: { 'If-None-Match': app.headers.etag } });
        assert.equal(again.status, 304, 'ETag revalidation');
        const since = await request(port, 'GET', '/app.js', { headers: { 'If-Modified-Since': app.headers['last-modified'] } });
        assert.equal(since.status, 304, 'Last-Modified revalidation');

        // The large assets need a login.
        for (const p of ['/muserver.wasm', '/shell_login.wasm?t=x', `/shell_login.data?t=${CACHE_VERSION}`, '/muserver.data', '/SHELL_LOGIN.DATA']) {
            const r = await request(port, 'GET', p);
            assert.ok(r.status === 401 || r.status === 404, `${p} -> ${r.status}`);
            assert.ok(r.body.length < 100, `${p} sent no file`);
        }

        // Other spellings of /index.html are not served raw (no solo page, no login bypass).
        for (const p of ['/index.html/', '/%69ndex.html', '//index.html', '/./index.html']) {
            const r = await request(port, 'GET', p);
            assert.equal(r.status, 302, `${p} -> ${r.status}`);
            assert.equal(r.headers.location, '/login.html');
        }

        for (const p of ['/../gateway/package.json', '/%2e%2e/gateway/package.json', '/..%2fgateway%2fpackage.json',
            '/.git/config', '/%00', '/nonexistent.js', '/..\\gateway\\package.json']) {
            const r = await request(port, 'GET', p);
            assert.ok(r.status === 404 || r.status === 400, `${p} -> ${r.status}`);
            assert.ok(!r.body.toString().includes('mu-gateway'), `${p} leaked a file`);
        }
        assert.equal((await request(port, 'POST', '/app.js')).status, 405);
    });

    await t.test('HTTP: register, bad password, invalid names, session', async () => {
        const a = await login(port, 'Alice', 'alice-pass');
        assert.equal(a.status, 200);
        assert.deepEqual(a.json, { ok: true, account: 'alice', registered: true });
        assert.match(a.setCookie, /HttpOnly/);
        assert.match(a.setCookie, /SameSite=Lax/);
        assert.doesNotMatch(a.setCookie, /Secure/, 'plain http: no Secure flag');
        aliceCookie = a.cookie;

        const b = await login(port, 'bob', 'bob-pass-1');
        assert.equal(b.status, 200);
        bobCookie = b.cookie;

        assert.equal((await login(port, 'alice', 'wrong-pass')).status, 401, 'bad password rejected');
        assert.equal((await login(port, 'ALICE', 'alice-pass')).json.registered, false, 'names are case-insensitive');
        assert.equal((await login(port, '../evil', 'whatever1')).status, 400);
        assert.equal((await login(port, 'abcdefghijk', 'whatever1')).status, 400);
        assert.equal((await login(port, 'carol', '123')).status, 400, 'short password');
        assert.ok(fs.existsSync(path.join(env.MU_SAVE_DIR, 'auth', 'alice.json')));
        assert.ok(!fs.readFileSync(path.join(env.MU_SAVE_DIR, 'auth', 'alice.json'), 'utf8').includes('alice-pass'));

        const s = await request(port, 'GET', '/api/session', { headers: { Cookie: aliceCookie } });
        assert.equal(s.status, 200);
        assert.equal(JSON.parse(s.body).account, 'alice');
        assert.equal((await request(port, 'GET', '/api/session')).status, 401);

        const idx = await request(port, 'GET', '/', { headers: { Cookie: aliceCookie } });
        assert.equal(idx.status, 200);
        assert.match(idx.headers['cache-control'], /no-store/);
        assert.ok(idx.body.toString().includes('window.MU_GATEWAY={"ws":"/ws","difficulty":1,"expRate":300,"account":"alice"}'));
        const alt = await request(port, 'GET', '/%69ndex.html', { headers: { Cookie: aliceCookie } });
        assert.equal(alt.status, 200);
        assert.match(alt.headers['cache-control'], /no-store/);
        assert.ok(alt.body.toString().includes('window.MU_GATEWAY='), 'other spellings get the injected page too');

        // Logged in: the large assets are served, with ranges.
        const auth = { Cookie: aliceCookie };
        const wasm = await request(port, 'HEAD', '/muserver.wasm', { headers: auth });
        assert.equal(wasm.status, 200);
        assert.equal(wasm.headers['content-type'], 'application/wasm');
        assert.equal(wasm.body.length, 0);
        const dataSize = fs.statSync(path.join(proto.REPO_DIR, 'web', 'shell_login.data')).size;
        const range = await request(port, 'GET', `/shell_login.data?t=${CACHE_VERSION}`, { headers: { ...auth, Range: 'bytes=0-15' } });
        assert.equal(range.status, 206);
        assert.equal(range.headers['content-range'], `bytes 0-15/${dataSize}`);
        assert.equal(range.body.length, 16);
        assert.equal(range.headers['content-type'], 'application/octet-stream');
        assert.match(range.headers['cache-control'], /max-age=604800/);
        const tail = await request(port, 'GET', '/shell_login.data', { headers: { ...auth, Range: 'bytes=-4' } });
        assert.equal(tail.status, 206);
        assert.equal(tail.body.length, 4);
        const bad = await request(port, 'GET', '/shell_login.data', { headers: { ...auth, Range: `bytes=${dataSize}-` } });
        assert.equal(bad.status, 416);

        // The service worker install (web/sw.js CORE_ASSETS + the data pack) works for a logged-in user:
        // its fetches are same-origin, so they carry the session cookie.
        const sw = fs.readFileSync(path.join(proto.REPO_DIR, 'web', 'sw.js'), 'utf8');
        const assets = eval(/const CORE_ASSETS = (\[[\s\S]*?\]);/.exec(sw)[1].replace(/CACHE_VERSION/g, JSON.stringify(CACHE_VERSION)));
        assets.push(`./shell_login.data?t=${CACHE_VERSION}`);
        for (const a of assets) {
            const r = await request(port, 'HEAD', a.replace(/^\.\//, '/'), { headers: auth });
            assert.equal(r.status, 200, `service worker precache ${a} -> ${r.status}`);
        }

        const cross = await request(port, 'POST', '/api/login', {
            headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
            body: JSON.stringify({ account: 'alice', password: 'alice-pass' }),
        });
        assert.equal(cross.status, 403, 'cross-origin login refused');
    });

    await t.test('WebSocket upgrade requires a session and the same origin', async () => {
        await assert.rejects(new Client(port, null).opened, { status: 401 });
        await assert.rejects(new Client(port, 'mu_session=forged-token-forged-token-forged-token-xx').opened, { status: 401 });
        await assert.rejects(new Client(port, aliceCookie, { origin: 'https://evil.example' }).opened, { status: 403 });
    });

    await t.test('two players log in, create and select their own characters', async () => {
        alice = new Client(port, aliceCookie);
        bob = new Client(port, bobCookie);
        assert.equal(await enterGame(alice), 1, 'alice login result');
        assert.equal(await enterGame(bob), 1, 'bob login result');
        assert.ok(alice.index >= 9000 && bob.index >= 9000 && alice.index !== bob.index, `${alice.index} ${bob.index}`);

        assert.equal((await characterList(alice)).count, 0);
        // A frame split across two WebSocket messages is reassembled.
        const create = alice.c1(proto.characterCreate('AliceDK', DB_CLASS_DK));
        let from = alice.frames.length;
        alice.sendRaw(create.subarray(0, 5));
        await new Promise((r) => setTimeout(r, 30));
        alice.sendRaw(create.subarray(5));
        assert.equal((await alice.waitFor(0xF3, 0x01, from)).payload[4], 1, 'alice create');

        // Several frames in one WebSocket message are split.
        from = bob.frames.length;
        bob.sendRaw(Buffer.concat([bob.c1(proto.characterListRequest()), bob.c1(proto.characterCreate('BobDK', DB_CLASS_DK))]));
        assert.equal((await bob.waitFor(0xF3, 0x00, from)).payload[4], 0, 'bob sees no characters');
        assert.equal((await bob.waitFor(0xF3, 0x01, from)).payload[4], 1, 'bob create');

        assert.equal((await bob.request(0xF3, 0x01, bob.c1(proto.characterCreate('alicedk', DB_CLASS_DK)))).payload[4], 0, 'names are unique');

        const la = await characterList(alice);
        const lb = await characterList(bob);
        assert.equal(la.count, 1);
        assert.equal(lb.count, 1);
        assert.ok(la.text.includes('AliceDK') && !la.text.includes('BobDK'));
        assert.ok(lb.text.includes('BobDK') && !lb.text.includes('AliceDK'));

        await alice.request(0xF3, 0x03, alice.c1(proto.characterSelect('AliceDK')));
        await bob.request(0xF3, 0x03, bob.c1(proto.characterSelect('BobDK')));
        assert.equal(alice.frames.filter((d) => d.head === 0xF3 && d.sub === 0x03).length, 1);
        assert.equal(bob.frames.filter((d) => d.head === 0xF3 && d.sub === 0x03).length, 1);
        assert.equal(alice.frames.filter((d) => d.head === 0xF1 && d.sub === 0x00).length, 1, 'one greeting each');
        assert.ok(fs.existsSync(path.join(env.MU_SAVE_DIR, 'char_AliceDK.dat')));
        assert.ok(fs.existsSync(path.join(env.MU_SAVE_DIR, 'account_alice.dat')));
        assert.ok(fs.existsSync(path.join(env.MU_SAVE_DIR, 'account_bob.dat')));
    });

    await t.test('a second socket for the same account replaces the first', async () => {
        const second = new Client(port, aliceCookie);
        const firstClosed = await alice.closed;
        assert.equal(firstClosed.code, 4001);
        assert.equal(await enterGame(second), 1, 'the new login is accepted, not "already connected"');
        const list = await characterList(second);
        assert.equal(list.count, 1);
        assert.ok(list.text.includes('AliceDK'));
        await second.request(0xF3, 0x03, second.c1(proto.characterSelect('AliceDK')));
        alice = second;
    });

    await t.test('garbage frames close only that socket', async () => {
        bob.sendRaw([0x00, 0x01, 0x02, 0x03]);
        assert.equal((await bob.closed).code, 4008);
        // alice is unaffected.
        await new Promise((r) => setTimeout(r, 300));
        assert.equal(alice.ws.readyState, WebSocket.OPEN);
    });

    await t.test('restart: SIGTERM saves and exits 0, characters and passwords persist', async () => {
        const exit = await gw.stop('SIGTERM');
        assert.equal(exit.code, 0, gw.output.slice(-2000));
        // alice is saved by her disconnect (the normal close path); nothing is left for the fallback.
        assert.match(gw.output, /1 session\(s\) closed and saved; fallback SaveAll: 0 character\(s\)/);
        assert.equal((await alice.closed).code, 1001);
        assert.deepEqual(fs.readdirSync(env.MU_SAVE_DIR).filter((f) => f.endsWith('.tmp')), []);

        gw = startGateway({ ...env, MU_ALLOW_REGISTER: 'false', MU_MAX_PLAYERS: '1' });
        await gw.ready;
        port = gw.port;

        // Sessions are in memory: the old cookie no longer works.
        await assert.rejects(new Client(port, aliceCookie).opened, { status: 401 });
        assert.equal((await login(port, 'alice', 'wrong-pass')).status, 401);
        assert.equal((await login(port, 'carol', 'carol-pass')).status, 401, 'registration disabled');
        assert.ok(!fs.existsSync(path.join(env.MU_SAVE_DIR, 'auth', 'carol.json')));

        let first = true;
        for (const [account, password, name] of [['alice', 'alice-pass', 'AliceDK'], ['bob', 'bob-pass-1', 'BobDK']]) {
            const l = await login(port, account, password);
            assert.equal(l.status, 200);
            assert.equal(l.json.registered, false);
            const c = new Client(port, l.cookie);
            assert.equal(await enterGame(c), 1);
            const list = await characterList(c);
            assert.equal(list.count, 1, `${account} still has one character`);
            assert.ok(list.text.includes(name));
            await c.request(0xF3, 0x03, c.c1(proto.characterSelect(name)));
            if (first) {
                // MU_MAX_PLAYERS=1: a second account is refused while alice plays.
                await assert.rejects(new Client(port, (await login(port, 'bob', 'bob-pass-1')).cookie).opened, { status: 503 });
                first = false;
            }
            c.ws.close();
            await c.closed;
            await new Promise((r) => setTimeout(r, 100)); // let the gateway process the close
        }

        // Logout ends the session.
        const l = await login(port, 'alice', 'alice-pass');
        const out = await request(port, 'POST', '/api/logout', { headers: { Cookie: l.cookie, Origin: `http://127.0.0.1:${port}` } });
        assert.equal(out.status, 200);
        assert.match(out.headers['set-cookie'][0], /Max-Age=0/);
        await assert.rejects(new Client(port, l.cookie).opened, { status: 401 });

        // Failed logins are rate limited per account, then per IP.
        for (let i = 0; i < 5; i++) assert.equal((await login(port, 'bob', 'wrong-pass')).status, 401);
        assert.equal((await login(port, 'bob', 'bob-pass-1')).status, 429, 'account locked for a while');
        for (let i = 0; i < 3; i++) assert.equal((await login(port, `dave${i}`, 'wrong-pass')).status, 401);
        const blocked = await login(port, 'alice', 'alice-pass');
        assert.equal(blocked.status, 429, 'IP blocked after 10 failures');

        assert.equal((await gw.stop('SIGINT')).code, 0);
    });
});

test('a fatal GameServer error at startup exits nonzero', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-gw-fatal-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const saveDir = path.join(tmp, 'saves');
    fs.mkdirSync(saveDir);
    fs.writeFileSync(path.join(saveDir, 'GameMaster.txt'), '"alice" "Hero1" notanumber\n'); // malformed: aborts Init
    const gw = startGateway({ MU_SAVE_DIR: saveDir, MU_LOG_DIR: path.join(tmp, 'logs') });
    gw.ready.catch(() => {});
    const exit = await gw.exited;
    assert.notEqual(exit.code, 0, gw.output.slice(-1000));
    assert.doesNotMatch(gw.output, /listening on/);
});

test('an unwritable save dir stops the gateway with a clear message', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-gw-rodir-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    fs.writeFileSync(path.join(tmp, 'file'), '');
    // A path below a regular file cannot be created, whatever the uid (root included).
    const gw = startGateway({ MU_SAVE_DIR: path.join(tmp, 'file', 'saves'), MU_LOG_DIR: path.join(tmp, 'logs') });
    gw.ready.catch(() => {});
    const exit = await gw.exited;
    assert.equal(exit.code, 1);
    assert.match(gw.output, /MU_SAVE_DIR \S+ is not writable by uid \S+ \(ENOTDIR\)\. Make that user own it/);
    assert.doesNotMatch(gw.output, /listening on|\n\s+at /, 'no stack trace');
});

// Resolves once `re` matches the gateway's output (log lines are written asynchronously).
async function waitForOutput(gw, re, ms = TIMEOUT_MS) {
    const until = Date.now() + ms;
    while (!re.test(gw.output)) {
        if (Date.now() > until) throw new Error(`timeout waiting for ${re} in:\n${gw.output.slice(-2000)}`);
        await new Promise((r) => setTimeout(r, 20));
    }
}

test('heartbeat text frames leave the game stream intact; every close is logged with its code and initiator', async (t) => {
    const { tmp, env } = tempEnv('mu-gw-heartbeat-', { MU_HEARTBEAT_MS: '250' });
    const gw = startGateway(env);
    t.after(async () => {
        if (gw.proc.exitCode === null) await gw.stop('SIGKILL');
        fs.rmSync(tmp, { recursive: true, force: true });
    });
    await gw.ready;
    const port = gw.port;
    const { cookie } = await login(port, 'kate', 'kate-pass');

    const first = new Client(port, cookie);
    assert.equal(await enterGame(first), 1);
    const until = Date.now() + TIMEOUT_MS;
    while (first.texts.length < 3 && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    assert.ok(first.texts.length >= 3, `keepalive text frames arrive (${first.texts.length})`);
    assert.ok(first.texts.every((x) => x.length > 0 && x.length <= 4), 'tiny frames');
    // The binary stream is unaffected: requests still get their answers, every frame decodes.
    assert.equal((await characterList(first)).count, 0);
    assert.equal(first.ws.readyState, WebSocket.OPEN, 'pongs keep the socket alive');

    // A gateway kick: a second socket for the account replaces the first.
    const second = new Client(port, cookie);
    assert.equal((await first.closed).code, 4001);
    await waitForOutput(gw, /\[ws\] kate: closing with 4001 \(Logged in from another window\)/);
    await waitForOutput(gw, /\[ws\] kate disconnected: code 4001 \(Logged in from another window\), by gateway, game session already ended, connected \d+s/);

    // The browser closes: the peer.
    assert.equal(await enterGame(second), 1);
    second.ws.close(1000, 'bye');
    await second.closed;
    await waitForOutput(gw, /\[ws\] kate disconnected: code 1000 \(bye\), by peer, game session live, connected \d+s/);

    // A text frame from the browser is a protocol error (the gateway's own text is one-way).
    const third = new Client(port, cookie);
    await third.opened;
    third.ws.send('hello');
    assert.equal((await third.closed).code, 4008);
    await waitForOutput(gw, /\[ws\] kate: text message\n.*\[ws\] kate: closing with 4008 \(Protocol error\)/);
    await waitForOutput(gw, /\[ws\] kate disconnected: code 4008 \(Protocol error\), by gateway/);

    assert.equal((await gw.stop('SIGTERM')).code, 0, gw.output.slice(-2000));
});

function tempEnv(prefix, extra = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const env = { MU_SAVE_DIR: path.join(tmp, 'saves'), MU_LOG_DIR: path.join(tmp, 'logs'), ...extra };
    return { tmp, env };
}

const countBy = (xs) => xs.reduce((m, x) => { m[x] = (m[x] || 0) + 1; return m; }, {});

test('MU_ASSET_BASE_URL: the page gets the CDN URL of the asset', async (t) => {
    const packFile = path.join(proto.REPO_DIR, 'web', 'shell_login.data');
    const pack = fs.readFileSync(packFile);
    if (pack.subarray(0, 40).toString('latin1').startsWith('version https://git-lfs.github.com/spec')) {
        t.skip('web/shell_login.data is a Git LFS pointer here');
        return;
    }
    const sha256 = require('node:crypto').createHash('sha256').update(pack).digest('hex');
    const { tmp, env } = tempEnv('mu-gw-asset-', { MU_ASSET_BASE_URL: 'https://cdn.example/mu-online-classic/' });
    const gw = startGateway(env);
    t.after(async () => {
        if (gw.proc.exitCode === null) await gw.stop('SIGKILL');
        fs.rmSync(tmp, { recursive: true, force: true });
    });
    await gw.ready;
    const l = await login(gw.port, 'carol', 'carol-pass');
    assert.equal(l.status, 200);
    const idx = await request(gw.port, 'GET', '/', { headers: { Cookie: l.cookie } });
    assert.equal(idx.status, 200);
    const assetUrl = `https://cdn.example/mu-online-classic/assets/${sha256}/shell_login.data`;
    assert.ok(idx.body.toString().includes(`window.MU_GATEWAY={"ws":"/ws","difficulty":0,"account":"carol","assetUrl":"${assetUrl}","assetSize":${pack.length}}`),
        idx.body.toString().slice(0, 600));
    assert.match(gw.output, /game assets for the page: https:\/\/cdn\.example\//);
    // The gateway copy stays available (the fallback).
    const range = await request(gw.port, 'GET', `/shell_login.data?t=${CACHE_VERSION}`, { headers: { Cookie: l.cookie, Range: 'bytes=0-3' } });
    assert.equal(range.status, 206);
    // 404 either way here (no sidecar outside the Docker image); the rule itself is
    // isSidecar in test/asset.test.cjs.
    assert.equal((await request(gw.port, 'GET', '/shell_login.data.sha256', { headers: { Cookie: l.cookie } })).status, 404);
    assert.equal((await gw.stop('SIGTERM')).code, 0);
});

test('an MU_ASSET_BASE_URL that is not a plain https:// URL stops the gateway', async (t) => {
    const { tmp, env } = tempEnv('mu-gw-badasset-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const bad = ['http://cdn.example/mu', 'garbage', 'cdn.example/mu', 'ftp://cdn.example/mu', 'https://cdn.example/mu?v=1',
        'https://cdn.example/mu#x', 'https://user:pw@cdn.example/mu', 'https://', 'https:// cdn.example'];
    await Promise.all(bad.map(async (value) => {
        const gw = startGateway({ ...env, MU_ASSET_BASE_URL: value });
        gw.ready.catch(() => {});
        const exit = await gw.exited;
        assert.equal(exit.code, 1, `${value}: ${gw.output}`);
        assert.match(gw.output, /MU_ASSET_BASE_URL must be an https:\/\/ URL/, value);
        assert.doesNotMatch(gw.output, /listening on|\n\s+at /, `${value}: no stack trace`);
    }));
});

test('login limits hold under parallel requests', async (t) => {
    const { tmp, env } = tempEnv('mu-gw-limits-', { MU_TRUST_PROXY: '1' });
    const gw = startGateway(env);
    t.after(async () => {
        if (gw.proc.exitCode === null) await gw.stop('SIGKILL');
        fs.rmSync(tmp, { recursive: true, force: true });
    });
    await gw.ready;
    const port = gw.port;
    const from = (ip) => ({ 'CF-Connecting-IP': ip });
    assert.equal((await login(port, 'victim', 'correct-horse', from('198.51.100.1'))).status, 200);

    await t.test('a parallel burst on one account is counted before scrypt runs', async () => {
        const before = (gw.output.match(/failed login for victim/g) || []).length;
        const res = await Promise.all(Array.from({ length: 60 }, (_, i) => login(port, 'victim', `wrong-${i}-pass`, from('203.0.113.9'))));
        const by = countBy(res.map((r) => r.status));
        assert.ok((by[401] || 0) <= 5, `at most 5 passwords checked, got ${JSON.stringify(by)}`);
        assert.equal((by[401] || 0) + (by[429] || 0) + (by[503] || 0), 60, JSON.stringify(by));
        // Sequential attempts then use up exactly the rest of the 5 allowed for this account and IP.
        let checked = by[401] || 0;
        for (let i = 0; i < 10; i++) {
            const r = await login(port, 'victim', `wrong-seq-${i}`, from('203.0.113.9'));
            if (r.status === 429) break;
            assert.equal(r.status, 401);
            checked++;
        }
        assert.equal(checked, 5, 'exactly 5 passwords checked in total');
        await new Promise((r) => setTimeout(r, 50));
        const after = (gw.output.match(/failed login for victim/g) || []).length;
        assert.equal(after - before, 5, 'failed-login log lines');
    });

    await t.test('rotating IPs on one account: one check at a time', async () => {
        const res = await Promise.all(Array.from({ length: 30 }, (_, i) => login(port, 'victim', `wrong-${i}-pass`, from(`192.0.2.${i + 1}`))));
        const by = countBy(res.map((r) => r.status));
        assert.ok((by[401] || 0) < 30 && (by[429] || 0) >= 1, JSON.stringify(by));
    });

    await t.test("another IP's failures do not lock the owner out", async () => {
        for (let i = 0; i < 5; i++) await login(port, 'victim', 'wrong-pass', from('203.0.113.50'));
        assert.equal((await login(port, 'victim', 'correct-horse', from('203.0.113.50'))).status, 429, 'blocked for that IP');
        assert.equal((await login(port, 'victim', 'correct-horse', from('198.51.100.1'))).status, 200, 'the owner still gets in');
    });

    await t.test('a parallel registration burst creates at most 5 accounts per IP', async () => {
        const res = await Promise.all(Array.from({ length: 25 }, (_, i) => login(port, `reg${i}`, 'reg-password', from('203.0.113.77'))));
        const created = res.filter((r) => r.status === 200 && r.json.registered).length;
        assert.ok(created >= 1 && created <= 5, `created ${created}`);
        for (let i = 0; i < 6; i++) await login(port, `seq${i}`, 'reg-password', from('203.0.113.77'));
        const files = fs.readdirSync(path.join(env.MU_SAVE_DIR, 'auth')).filter((f) => /^(reg|seq)\d+\.json$/.test(f));
        assert.ok(files.length <= 5, `accounts on disk: ${files.length}`);
    });

    await t.test('IPv6 addresses share limits per /64', async () => {
        for (let i = 1; i <= 10; i++) assert.equal((await login(port, 'victim', 'wrong-pass', from(`2001:db8:aa:bb::${i.toString(16)}`))).status, i <= 5 ? 401 : 429);
        // Every address of that /64 is the same client for the limits.
        const r = await login(port, 'victim', 'correct-horse', from('2001:db8:aa:bb:ffff::1'));
        assert.equal(r.status, 429, 'same /64 is blocked');
        assert.equal((await login(port, 'victim', 'correct-horse', from('2001:db8:aa:bc::1'))).status, 200, 'another /64 is not');
    });

    await t.test('a registration refused by the cap does not count as failed logins', async () => {
        const ip = from('203.0.113.88');
        for (let i = 0; i < 5; i++) assert.equal((await login(port, `cap${i}`, 'reg-password', ip)).status, 200);
        for (let i = 5; i < 15; i++) {
            const r = await login(port, `cap${i}`, 'reg-password', ip);
            assert.equal(r.status, 429);
            assert.equal(r.json.code, 'register_limit');
            assert.ok(Number(r.headers['retry-after']) > 0);
        }
        assert.equal((await login(port, 'victim', 'correct-horse', ip)).status, 200, 'existing accounts still log in from that IP');
    });

    await t.test('the per-account backstop does not lock out IPs that logged in before', async () => {
        assert.equal((await login(port, 'owner', 'owner-secret', from('198.51.100.2'))).status, 200);
        for (let s = 0; s < 20; s++) {
            for (let i = 0; i < 5; i++) assert.equal((await login(port, 'owner', `wrong-${i}-pass`, from(`2001:db8:ee:${s.toString(16)}::1`))).status, 401);
        }
        const stranger = await login(port, 'owner', 'owner-secret', from('203.0.113.99'));
        assert.equal(stranger.status, 429, 'backstop reached for unknown IPs');
        assert.ok(Number(stranger.headers['retry-after']) > 60);
        assert.equal((await login(port, 'owner', 'owner-secret', from('198.51.100.2'))).status, 200, 'the owner\'s known IP still gets in');
    });

    await t.test('scrypt work is bounded: excess logins get 503 with Retry-After', async () => {
        const res = await Promise.all(Array.from({ length: 120 }, (_, i) => login(port, `busy${i}`, 'busy-password', from(`198.18.${i >> 8}.${i & 255}`))));
        const by = countBy(res.map((r) => r.status));
        assert.ok((by[503] || 0) >= 1, JSON.stringify(by));
        assert.equal(res.find((r) => r.status === 503).json.error, 'Server busy, try again in a moment');
        // Still serves files and logins afterwards.
        assert.equal((await request(port, 'GET', '/style.css')).status, 200);
        assert.equal((await login(port, 'victim', 'correct-horse', from('198.51.100.1'))).status, 200);
    });
});

test('--set-password sets a password without registration', async (t) => {
    const { tmp, env } = tempEnv('mu-gw-setpw-', { MU_ALLOW_REGISTER: 'false' });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const setPassword = (account, input) => new Promise((resolve) => {
        const p = spawn(process.execPath, [GATEWAY, '--set-password', account], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '';
        p.stdout.on('data', (d) => { out += d; });
        p.stderr.on('data', (d) => { out += d; });
        p.on('exit', (code) => resolve({ code, out }));
        p.stdin.end(input);
    });
    let r = await setPassword('Alice', 'first-pass\n');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Created account alice/);
    r = await setPassword('alice', 'second-pass\n');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Updated account alice/);
    assert.notEqual((await setPassword('alice', '123\n')).code, 0, 'short password refused');
    assert.notEqual((await setPassword('../x', 'whatever-1\n')).code, 0, 'bad name refused');

    const gw = startGateway(env);
    t.after(async () => { if (gw.proc.exitCode === null) await gw.stop('SIGKILL'); });
    await gw.ready;
    assert.equal((await login(gw.port, 'alice', 'first-pass')).status, 401);
    const ok = await login(gw.port, 'alice', 'second-pass');
    assert.equal(ok.status, 200);
    assert.equal(ok.json.registered, false);
    assert.equal((await gw.stop('SIGTERM')).code, 0);
});

// SDHP_CHARACTER_INFO_SAVE_SEND: Inventory[76][10] at byte 88 (see server.test.cjs).
function savedItemSlots(file) {
    const buf = fs.readFileSync(file);
    const slots = [];
    for (let i = 0; i < 76; i++) if (!buf.subarray(88 + i * 10, 98 + i * 10).every((b) => b === 0xFF)) slots.push(i);
    return slots;
}

test('SIGTERM in the middle of a trade keeps the traded item', async (t) => {
    const { tmp, env } = tempEnv('mu-gw-trade-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    fs.mkdirSync(env.MU_SAVE_DIR, { recursive: true });
    fs.writeFileSync(path.join(env.MU_SAVE_DIR, 'GameMaster.txt'), '"alice"\t"AliceGM"\t2\nend\n');
    const gw = startGateway(env);
    t.after(async () => { if (gw.proc.exitCode === null) await gw.stop('SIGKILL'); });
    await gw.ready;
    const port = gw.port;

    const players = {};
    for (const [account, name] of [['alice', 'AliceGM'], ['bob', 'BobTrader']]) {
        const l = await login(port, account, `${account}-password`);
        const c = new Client(port, l.cookie);
        assert.equal(await enterGame(c), 1);
        await characterList(c);
        assert.equal((await c.request(0xF3, 0x01, c.c1(proto.characterCreate(name, DB_CLASS_DK)))).payload[4], 1);
        await c.request(0xF3, 0x03, c.c1(proto.characterSelect(name)));
        players[account] = c;
    }
    const { alice, bob } = players;
    await new Promise((r) => setTimeout(r, 2500)); // both reach the playing state (server timers)
    alice.sendRaw(proto.frameC1(proto.chat('AliceGM', '/gm')));
    alice.sendRaw(proto.frameC1(proto.chat('AliceGM', '/make 0 1 0 0 0 0 0')));
    bob.sendRaw(proto.frameC1(proto.chat('BobTrader', '/re on')));
    await new Promise((r) => setTimeout(r, 300));

    // Waits for a frame with this head (trade packets have no sub-code).
    const waitHead = async (c, head, from) => {
        const deadline = Date.now() + TIMEOUT_MS;
        while (!c.frames.slice(from).some((d) => d.head === head) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
        assert.ok(c.frames.slice(from).some((d) => d.head === head), `frame ${head.toString(16)}`);
    };
    let from = bob.frames.length;
    alice.sendRaw(alice.c1(Uint8Array.of(0xC1, 5, 0x36, bob.index >> 8, bob.index & 0xFF))); // trade request
    await waitHead(bob, 0x36, from);
    from = alice.frames.length;
    const resp = new Uint8Array(20); resp[0] = 0xC1; resp[1] = 20; resp[2] = 0x37; resp[3] = 1; // accept
    bob.sendRaw(bob.c1(resp));
    await waitHead(alice, 0x37, from);
    from = bob.frames.length;
    const move = new Uint8Array(14); move[0] = 0xC1; move[1] = 14; move[2] = 0x24; move[4] = 12; move[12] = 1; // inventory 12 -> trade 0
    alice.sendRaw(alice.c1(move));
    await waitHead(bob, 0x39, from); // the item shows in bob's trade window

    const exit = await gw.stop('SIGTERM');
    assert.equal(exit.code, 0, gw.output.slice(-2000));
    assert.match(gw.output, /2 session\(s\) closed and saved; fallback SaveAll: 0 character\(s\)/);
    assert.equal((await alice.closed).code, 1001);
    assert.deepEqual(savedItemSlots(path.join(env.MU_SAVE_DIR, 'char_AliceGM.dat')).filter((s) => s >= 12), [12], 'the item is back in the inventory on disk');
});

test('Cloudflare Access mode: the Access login is the only login', async (t) => {
    const { TEAM_DOMAIN, AUD, makeKey, signToken, startJwks } = accessFixture;
    const key = makeKey('e2e-kid');
    const forged = makeKey('e2e-kid');
    const jwks = await startJwks([key]);
    t.after(() => jwks.close());
    const { tmp, env } = tempEnv('mu-gw-access-', { MU_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, MU_ACCESS_AUD: AUD, MU_ACCESS_CERTS_URL: jwks.url });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // An existing account with game data, linked to its owner by the admin CLI.
    fs.mkdirSync(env.MU_SAVE_DIR, { recursive: true });
    fs.writeFileSync(path.join(env.MU_SAVE_DIR, 'account_owner.dat'), Buffer.alloc(16));
    const cli = (...args) => new Promise((resolve) => {
        const p = spawn(process.execPath, [GATEWAY, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        p.stdout.on('data', (d) => { out += d; });
        p.stderr.on('data', (d) => { out += d; });
        p.on('exit', (code) => resolve({ code, out }));
    });
    let r = await cli('--link-identity', 'Owner@Example.com', 'Owner');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Linked owner@example\.com to account owner \(existing game data\)/);
    r = await cli('--link-identity', 'other@example.com', 'owner');
    assert.notEqual(r.code, 0);
    assert.match(r.out, /already linked to another email/);
    assert.notEqual((await cli('--link-identity', 'x@example.com')).code, 0, 'account missing');
    assert.notEqual((await cli('--link-identity', 'x@example.com', '../evil')).code, 0, 'bad name');

    const gw = startGateway(env);
    t.after(async () => { if (gw.proc.exitCode === null) await gw.stop('SIGKILL'); });
    await gw.ready;
    const port = gw.port;
    assert.match(gw.output, /Cloudflare Access mode: 1 signing key\(s\)/);
    assert.match(gw.output, /login: Cloudflare Access \(test-team\.cloudflareaccess\.com\)/);
    const origin = `http://127.0.0.1:${port}`;
    const jwt = (email) => ({ 'Cf-Access-Jwt-Assertion': signToken(key, { email }) });
    const newbie = jwt('newbie@example.com');

    await t.test('no or invalid token: refused; healthz is open', async () => {
        const h = await request(port, 'GET', '/healthz');
        assert.equal(h.status, 200);
        assert.deepEqual(JSON.parse(h.body), { ok: true });
        for (const p of ['/', '/index.html', '/app.js', '/muserver.wasm', `/shell_login.data?t=${CACHE_VERSION}`, '/account.html', '/login.html', '/api/session']) {
            const none = await request(port, 'GET', p);
            assert.equal(none.status, 401, `${p} without a token -> ${none.status}`);
            assert.ok(none.body.length < 200, `${p} sent no file`);
            const bad = await request(port, 'GET', p, { headers: { 'Cf-Access-Jwt-Assertion': signToken(forged) } });
            assert.equal(bad.status, 403, `${p} with a forged token -> ${bad.status}`);
        }
        const expired = await request(port, 'GET', '/', { headers: { 'Cf-Access-Jwt-Assertion': signToken(key, { exp: Math.floor(Date.now() / 1000) - 600 }) } });
        assert.equal(expired.status, 403);
        const otherApp = await request(port, 'GET', '/', { headers: { 'Cf-Access-Jwt-Assertion': signToken(key, { aud: ['cd'.repeat(32)] }) } });
        assert.equal(otherApp.status, 403);
        assert.match(gw.output, /\[access\] refused GET/);
    });

    await t.test('no password login, registration or gateway session', async () => {
        const l = await request(port, 'POST', '/api/login', {
            headers: { ...newbie, 'Content-Type': 'application/json', Origin: origin },
            body: JSON.stringify({ account: 'newbie', password: 'whatever-1' }),
        });
        assert.equal(l.status, 404);
        assert.equal(l.headers['set-cookie'], undefined);
        assert.equal((await request(port, 'GET', '/login.js', { headers: newbie })).status, 404);
        const page = await request(port, 'GET', '/login.html', { headers: newbie });
        assert.equal(page.status, 302);
        assert.equal(page.headers.location, '/');
        assert.ok(!fs.existsSync(path.join(env.MU_SAVE_DIR, 'auth', 'newbie.json')));
    });

    await t.test('first visit: choose an account name, then the game page', async () => {
        const root = await request(port, 'GET', '/', { headers: newbie });
        assert.equal(root.status, 302);
        assert.equal(root.headers.location, '/account.html');
        assert.equal((await request(port, 'GET', '/%69ndex.html', { headers: newbie })).headers.location, '/account.html');
        const page = await request(port, 'GET', '/account.html', { headers: newbie });
        assert.equal(page.status, 200);
        assert.match(page.headers['cache-control'], /no-store/);
        assert.match(page.headers['content-security-policy'], /default-src 'self'/);
        assert.ok(page.body.toString().includes('/account.js'));
        assert.equal((await request(port, 'GET', '/account.js', { headers: newbie })).status, 200);
        const s = await request(port, 'GET', '/api/session', { headers: newbie });
        assert.equal(s.status, 401);
        assert.equal(JSON.parse(s.body).email, 'newbie@example.com');
        // Static files need only the token.
        assert.equal((await request(port, 'HEAD', '/muserver.wasm', { headers: newbie })).status, 200);
        // Without an account the WebSocket is refused.
        await assert.rejects(new Client(port, null, { headers: newbie }).opened, { status: 403 });

        const choose = (account, headers = newbie, extra = {}) => request(port, 'POST', '/api/account', {
            headers: { ...headers, 'Content-Type': 'application/json', Origin: origin, ...extra },
            body: JSON.stringify({ account }),
        });
        assert.equal((await choose('newbie', newbie, { Origin: 'https://evil.example' })).status, 403, 'cross-origin refused');
        assert.equal((await choose('../evil')).status, 400);
        assert.equal((await choose('abcdefghijk')).status, 400);
        let c = await choose('Owner');
        assert.equal(c.status, 409, 'an existing account cannot be claimed');
        assert.equal(JSON.parse(c.body).code, 'taken');
        c = await choose('Newbie');
        assert.equal(c.status, 200, c.body.toString());
        assert.deepEqual(JSON.parse(c.body), { ok: true, account: 'newbie' });
        assert.match(gw.output, /new account newbie linked/);
        assert.doesNotMatch(gw.output, /newbie@example\.com/, 'the email is not logged');
        c = await choose('another');
        assert.equal(c.status, 409);
        assert.equal(JSON.parse(c.body).code, 'linked');
        assert.equal((await choose('newbie', jwt('third@example.com'))).status, 409, 'taken by the first email');

        const idx = await request(port, 'GET', '/', { headers: newbie });
        assert.equal(idx.status, 200);
        assert.match(idx.headers['cache-control'], /no-store/);
        assert.ok(idx.body.toString().includes('window.MU_GATEWAY={"ws":"/ws","difficulty":0,"account":"newbie"}'));
        const again = await request(port, 'GET', '/account.html', { headers: newbie });
        assert.equal(again.status, 302);
        assert.equal(again.headers.location, '/');
        const s2 = await request(port, 'GET', '/api/session', { headers: newbie });
        assert.equal(s2.status, 200);
        assert.deepEqual(JSON.parse(s2.body), { account: 'newbie', email: 'newbie@example.com' });

        // The CF_Authorization cookie works too (any case of the email maps the same).
        const viaCookie = await request(port, 'GET', '/', { headers: { Cookie: `CF_Authorization=${signToken(key, { email: 'OWNER@example.com' })}` } });
        assert.equal(viaCookie.status, 200);
        assert.ok(viaCookie.body.toString().includes('"account":"owner"'), 'the linked existing account');
    });

    await t.test('WebSocket: token required, one session per account, logout', async () => {
        await assert.rejects(new Client(port, null).opened, { status: 401 });
        await assert.rejects(new Client(port, null, { headers: { 'Cf-Access-Jwt-Assertion': signToken(forged, { email: 'newbie@example.com' }) } }).opened, { status: 403 });
        await assert.rejects(new Client(port, null, { headers: newbie, origin: 'https://evil.example' }).opened, { status: 403 });

        const first = new Client(port, null, { headers: newbie });
        assert.equal(await enterGame(first), 1);
        assert.equal((await characterList(first)).count, 0);
        const second = new Client(port, `CF_Authorization=${signToken(key, { email: 'newbie@example.com' })}`);
        assert.equal((await first.closed).code, 4001, 'the newer socket replaces the older one');
        assert.equal(await enterGame(second), 1);
        await characterList(second);
        assert.equal((await second.request(0xF3, 0x01, second.c1(proto.characterCreate('NewbieDK', DB_CLASS_DK)))).payload[4], 1);
        assert.ok(fs.existsSync(path.join(env.MU_SAVE_DIR, 'account_newbie.dat')), 'saved under the chosen account');

        const get = await request(port, 'GET', '/api/logout', { headers: newbie });
        assert.equal(get.status, 303);
        assert.equal(get.headers.location, '/cdn-cgi/access/logout');
        await new Promise((r) => setTimeout(r, 100));
        assert.equal(second.ws.readyState, WebSocket.OPEN, 'a GET does not end the game session');
        const post = await request(port, 'POST', '/api/logout', { headers: { ...newbie, Origin: origin } });
        assert.equal(post.status, 303);
        assert.equal(post.headers.location, '/cdn-cgi/access/logout');
        assert.equal((await second.closed).code, 4000);
    });

    assert.equal((await gw.stop('SIGTERM')).code, 0, gw.output.slice(-2000));
});

test('Cloudflare Access settings are checked at startup', async (t) => {
    const { tmp, env } = tempEnv('mu-gw-badaccess-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const cases = [
        [{ MU_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com' }, /needs both MU_ACCESS_TEAM_DOMAIN and MU_ACCESS_AUD/],
        [{ MU_ACCESS_AUD: accessFixture.AUD }, /needs both/],
        [{ MU_ACCESS_TEAM_DOMAIN: 'http://team.cloudflareaccess.com', MU_ACCESS_AUD: accessFixture.AUD }, /MU_ACCESS_TEAM_DOMAIN must be an https:\/\/ host/],
        [{ MU_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com', MU_ACCESS_AUD: 'nope' }, /MU_ACCESS_AUD must be/],
    ];
    await Promise.all(cases.map(async ([extra, re]) => {
        const gw = startGateway({ ...env, ...extra });
        gw.ready.catch(() => {});
        const exit = await gw.exited;
        assert.equal(exit.code, 1, gw.output);
        assert.match(gw.output, re);
        assert.doesNotMatch(gw.output, /listening on|\n\s+at /, 'no stack trace');
    }));
});
