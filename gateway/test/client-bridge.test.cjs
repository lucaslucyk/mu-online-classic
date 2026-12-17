'use strict';
// Runs web/app.js in a VM with a stub DOM to check both bridges:
// - gateway mode (window.MU_GATEWAY set): WebSocket transport, no server worker;
// - solo mode (no MU_GATEWAY): the Web Worker bridge, as before;
// - the game asset pack from a CDN (MU_GATEWAY.assetUrl) with the gateway's copy as fallback,
//   and its caching by the page and web/sw.js (also run in a VM).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS = fs.readFileSync(path.resolve(__dirname, '..', '..', 'web', 'app.js'), 'utf8');
const SW_JS = fs.readFileSync(path.resolve(__dirname, '..', '..', 'web', 'sw.js'), 'utf8');
const BUILD_VERSION = /const BUILD_VERSION = window\.BUILD_VERSION = '([^']+)'/.exec(APP_JS)[1];

class FakeWebSocket {
    constructor(url) {
        this.url = url;
        this.readyState = FakeWebSocket.CONNECTING;
        this.sent = [];
        this.closedWith = null;
        this.listeners = {};
        FakeWebSocket.instances.push(this);
    }
    send(b) {
        if (this.readyState !== FakeWebSocket.OPEN) throw new Error('send before open');
        this.sent.push(Uint8Array.from(b));
    }
    close(code, reason) { this.closedWith = [code, reason]; this.readyState = FakeWebSocket.CLOSING; }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    // Test helpers driving the socket.
    _open() { this.readyState = FakeWebSocket.OPEN; this.onopen && this.onopen({}); }
    _message(bytes) { this.onmessage && this.onmessage({ data: Uint8Array.from(bytes).buffer }); }
    _close(code, reason) {
        this.readyState = FakeWebSocket.CLOSED;
        const ev = { code, reason };
        this.onclose && this.onclose(ev);
        (this.listeners.close || []).forEach((fn) => fn(ev));
    }
}
FakeWebSocket.CONNECTING = 0;
FakeWebSocket.OPEN = 1;
FakeWebSocket.CLOSING = 2;
FakeWebSocket.CLOSED = 3;

// `assetFetch(url, init)` answers every fetch but /api/session (the asset tests).
// `sessionFetch(init)` answers /api/session (default: a response with `sessionStatus`).
// `docListeners` / `winListeners` record addEventListener calls as { fn, capture };
// `globals` adds or overrides sandbox globals (FS, innerHeight, localStorage, ...).
function loadApp({ gateway, sessionStatus = 200, sessionFetch, assetFetch, navigator = {}, caches, elements = {}, globals = {} }) {
    FakeWebSocket.instances = [];
    const docListeners = {};
    const winListeners = {};
    const record = (into) => (type, fn, capture) => { (into[type] = into[type] || []).push({ fn, capture: !!capture }); };
    const workers = [];
    const fetches = [];
    const sandbox = {
        console: { log() {}, warn() {}, error() {} },
        setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams, Uint8Array, Promise, ReadableStream, Response,
        location: { protocol: 'https:', host: 'mu.example.org', hostname: 'mu.example.org', search: '', replace(u) { sandbox.redirectedTo = u; }, reload() { sandbox.reloaded = true; } },
        document: {
            readyState: 'complete',
            getElementById: (id) => elements[id] || null,
            querySelectorAll: () => [],
            addEventListener: record(docListeners),
            hasFocus: () => true,
        },
        navigator,
        localStorage: { getItem: () => null, setItem() {} },
        WebSocket: FakeWebSocket,
        Worker: class { constructor(url) { this.url = url; this.posted = []; workers.push(this); } postMessage(m) { this.posted.push(m); } },
        fetch: (url, init) => {
            fetches.push(url);
            if (assetFetch && url !== '/api/session') return assetFetch(url, init);
            if (sessionFetch) return sessionFetch(init);
            return Promise.resolve({ status: sessionStatus, ok: sessionStatus === 200 });
        },
        addEventListener: record(winListeners),
        ...globals,
    };
    sandbox.window = sandbox;
    sandbox.window.location = sandbox.location;
    if (gateway) sandbox.MU_GATEWAY = gateway;
    if (caches) sandbox.caches = caches;
    vm.createContext(sandbox);
    vm.runInContext(APP_JS, sandbox, { filename: 'app.js' });

    // Stand-in for the client wasm exports used by the bridge.
    const heap = new Uint8Array(70000);
    const pushes = [];
    const M = sandbox.Module;
    M.HEAPU8 = heap;
    M._mu_net_get_push_buffer = () => 16;
    M._mu_net_push_packet = (len) => pushes.push(Uint8Array.from(heap.subarray(16, 16 + len)));
    M._mu_net_push_disconnect = () => pushes.push('disconnect');
    return { sandbox, workers, fetches, pushes, docListeners, winListeners };
}

const flush = () => new Promise((r) => setImmediate(r));

test('gateway mode: WebSocket bridge, no server worker', async () => {
    const { sandbox, workers, fetches, pushes } = loadApp({ gateway: { ws: '/ws', difficulty: 2 } });
    const bridge = sandbox.soloBridge;
    assert.equal(workers.length, 0, 'no GameServer worker in gateway mode');
    assert.ok(fetches.includes('/api/session'), 'session is checked on load');
    assert.equal(bridge.getRealm(), 2, 'realm badge shows the server difficulty');

    bridge.flushQueue(); // onRuntimeInitialized
    bridge.connect(4);   // realm is ignored
    const ws = FakeWebSocket.instances[0];
    assert.equal(ws.url, 'wss://mu.example.org/ws');
    assert.equal(ws.binaryType, 'arraybuffer');

    // Sends before open are queued, copied and flushed in order.
    const heapView = new Uint8Array([0xC1, 4, 0xF3, 0]);
    bridge.send(heapView);
    heapView[0] = 0; // the client reuses its heap: the queued copy must not change
    bridge.send(new Uint8Array([0xC1, 3, 9]));
    assert.equal(ws.sent.length, 0);
    ws._open();
    assert.deepEqual(ws.sent.map((b) => Array.from(b)), [[0xC1, 4, 0xF3, 0], [0xC1, 3, 9]]);
    bridge.send(new Uint8Array([0xC1, 3, 7]));
    assert.equal(ws.sent.length, 3);

    // Incoming data is pushed in chunks of at most 65536 bytes.
    const big = new Uint8Array(70000).map((_, i) => i & 0xFF);
    ws._message(big);
    assert.deepEqual(pushes.map((p) => p.length), [65536, 70000 - 65536]);
    assert.equal(pushes[1][0], 65536 & 0xFF);

    // A server close of the current socket fires FD_CLOSE and re-checks the session.
    pushes.length = 0;
    ws._close(1006, '');
    assert.deepEqual(pushes, ['disconnect']);
    assert.equal(fetches.filter((u) => u === '/api/session').length, 2);

    // Reconnect, then a client-side disconnect: the stale socket's events are ignored.
    bridge.connect(0);
    const ws2 = FakeWebSocket.instances[1];
    ws2._open();
    bridge.disconnect();
    assert.deepEqual(ws2.closedWith, [1000, 'Client disconnect']);
    ws2._message([0xC1, 3, 1]);
    ws2._close(1000, '');
    assert.deepEqual(pushes, ['disconnect'], 'no push from a stale socket');

    // Connecting again closes the previous socket first.
    bridge.connect(0);
    const ws3 = FakeWebSocket.instances[2];
    bridge.connect(0);
    assert.ok(ws3.closedWith, 'previous socket closed on reconnect');
    ws3._close(1000, '');
    assert.deepEqual(pushes, ['disconnect']);

    // Saves are server-side: no localStorage, no worker.
    bridge.saveNow();
    sandbox.soloSaveGameNow();
    sandbox.soloExportSave();
    assert.equal(workers.length, 0);

    // Exit closes the socket and reloads after its close.
    const ws4 = FakeWebSocket.instances[3];
    ws4._open();
    sandbox.soloExitGame();
    assert.deepEqual(ws4.closedWith, [1000, 'Exit']);
    ws4._close(1000, 'Exit');
    assert.equal(sandbox.reloaded, true);
});

for (const code of [4000, 4001, 4002, 4008, 4009]) {
    test(`gateway mode: close ${code} ends the session for good (no reconnect until reload)`, async () => {
        const { sandbox, pushes } = loadApp({ gateway: { ws: '/ws' } });
        const toasts = [];
        sandbox.muShowToast = (m) => toasts.push(m);
        const bridge = sandbox.soloBridge;
        bridge.flushQueue();
        bridge.connect(0);
        const ws = FakeWebSocket.instances[0];
        ws._open();
        ws._close(code, 'x');
        assert.deepEqual(pushes, ['disconnect'], 'the client sees FD_CLOSE');
        assert.equal(toasts.length, 1);
        assert.match(toasts[0], /Reload the page/);

        // The client's auto-reconnect: fails locally, without a new WebSocket.
        for (let i = 0; i < 3; i++) bridge.connect(0);
        assert.equal(FakeWebSocket.instances.length, 1, 'no new socket');
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(pushes, ['disconnect', 'disconnect', 'disconnect', 'disconnect'], 'each attempt fails with FD_CLOSE');
        bridge.send(new Uint8Array([0xC1, 3, 1])); // ignored, no socket
    });
}

test('gateway mode: a non-terminal close still lets the client reconnect', () => {
    const { sandbox } = loadApp({ gateway: { ws: '/ws' } });
    const bridge = sandbox.soloBridge;
    bridge.flushQueue();
    bridge.connect(0);
    FakeWebSocket.instances[0]._open();
    FakeWebSocket.instances[0]._close(1001, 'Server is shutting down');
    bridge.connect(0);
    assert.equal(FakeWebSocket.instances.length, 2);
});

test('gateway mode: an expired session redirects to the login page', async () => {
    const { sandbox } = loadApp({ gateway: { ws: '/ws' }, sessionStatus: 401 });
    await flush();
    assert.equal(sandbox.redirectedTo, '/login.html');
});

// sessionStorage stand-in.
function fakeSessionStorage() {
    const m = new Map();
    return { map: m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
}

// Opens a gateway socket, closes it (code 1006) and waits for the session check.
async function dropSocket(sandbox) {
    const bridge = sandbox.soloBridge;
    bridge.flushQueue();
    bridge.connect(0);
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    ws._open();
    ws._close(1006, '');
    await flush();
}

test('gateway mode: an Access redirect of /api/session reloads the page, at most once a minute', async () => {
    const inits = [];
    const sessionStorage = fakeSessionStorage();
    let answer = () => Promise.resolve({ type: 'basic', status: 200, ok: true });
    const { sandbox } = loadApp({
        gateway: { ws: '/ws' },
        sessionFetch: (init) => { inits.push(init); return answer(); },
        globals: { sessionStorage },
    });
    await flush();
    assert.equal(inits[0].redirect, 'manual', 'redirects are not followed');
    assert.equal(sandbox.reloaded, undefined);

    // The Access session expired: Cloudflare redirects the API call to its login.
    answer = () => Promise.resolve({ type: 'opaqueredirect', status: 0, ok: false });
    await dropSocket(sandbox);
    assert.equal(sandbox.reloaded, true, 'reloaded so Access can prompt the login');
    assert.equal(sandbox.redirectedTo, undefined);

    // Within the minute: no second reload (no loop).
    sandbox.reloaded = undefined;
    await dropSocket(sandbox);
    assert.equal(sandbox.reloaded, undefined, 'no reload loop');

    // Once the minute has passed it may reload again.
    sessionStorage.map.set('muSessionReloadAt', String(Date.now() - 61000));
    await dropSocket(sandbox);
    assert.equal(sandbox.reloaded, true);
});

test('gateway mode: a network error of the session check reloads only after a socket close', async () => {
    const sessionStorage = fakeSessionStorage();
    const { sandbox } = loadApp({
        gateway: { ws: '/ws' },
        sessionFetch: () => Promise.reject(new TypeError('Failed to fetch')),
        globals: { sessionStorage },
    });
    await flush();
    assert.equal(sandbox.reloaded, undefined, 'not on page load');
    await dropSocket(sandbox);
    assert.equal(sandbox.reloaded, true, 'after the socket closed');
});

test('gateway mode: without sessionStorage nothing guards a loop, so it never reloads', async () => {
    const { sandbox } = loadApp({
        gateway: { ws: '/ws' },
        sessionFetch: () => Promise.resolve({ type: 'opaqueredirect', status: 0, ok: false }),
    });
    await flush();
    await dropSocket(sandbox);
    assert.equal(sandbox.reloaded, undefined);
});

test('solo mode: the Web Worker bridge is unchanged', async () => {
    const { sandbox, workers } = loadApp({ gateway: null });
    assert.equal(FakeWebSocket.instances.length, 0);
    assert.equal(workers.length, 1);
    assert.match(workers[0].url, /^server_worker\.js\?v=login121$/);
    await flush();
    assert.equal(workers[0].posted[0].action, 'INIT');
    sandbox.soloBridge.connect(3);
    assert.equal(workers[0].posted.length, 1, 'connect waits for SERVER_READY');
    workers[0].onmessage({ data: { type: 'SERVER_READY', difficulty: 0 } });
    await flush();
    assert.deepEqual(workers[0].posted.slice(1).map((m) => m.action), ['SWITCH_REALM', 'CONNECT_PLAYER']);
    assert.equal(workers[0].posted[1].payload.mode, 3);
    assert.equal(FakeWebSocket.instances.length, 0, 'solo never opens a WebSocket');
});

// ── Server list: only the server's realm (window.muKeepServerRealm) ────────

const REALM_STRIDE = 0x21e;
const REALMS = ['Arcadia [Easy]', 'Valhalla [Medium]', 'Asgard [Hard]', 'Elysium [Easy FUN]', 'Olympus [Med FUN]', 'Atlantis [Hard FUN]'];
const REALM_LOADS = [25, 50, 75, 25, 50, 75];

// The table as src/client/browser/shell_login.cpp main() fills it.
function writeRealmTable(heap, base) {
    REALMS.forEach((name, i) => {
        const off = base + i * REALM_STRIDE;
        for (let k = 0; k < name.length; k++) heap[off + k] = name.charCodeAt(k);
        heap[off + 0x14] = 1;
        heap[off + 0x2c] = i;
        heap[off + 0x2e] = REALM_LOADS[i];
    });
}
const slotName = (heap, off) => String.fromCharCode(...heap.subarray(off, heap.indexOf(0, off)));
const visibleSlots = (heap, base) => [0, 1, 2, 3, 4, 5].filter((i) => heap[base + i * REALM_STRIDE + 0x14] !== 0);

for (const difficulty of [0, 1, 5]) {
    test(`gateway mode: the server list shows only the server's realm (difficulty ${difficulty})`, () => {
        const { sandbox } = loadApp({ gateway: { ws: '/ws', difficulty } });
        const M = sandbox.Module;
        assert.equal(M.postRun.length, 1);
        assert.equal(M.postRun[0], sandbox.muKeepServerRealm, 'runs right after main()');
        const heap = M.HEAPU8;
        heap.set(Buffer.from('Arcadia [Easy]\0'), 500); // a lone copy of the name (its string literal)
        const base = 4000;
        writeRealmTable(heap, base);
        assert.equal(M.postRun[0](), true);
        assert.deepEqual(visibleSlots(heap, base), [0]);
        assert.equal(slotName(heap, base), REALMS[difficulty]);
        assert.equal(heap[base + 0x2c] | (heap[base + 0x2d] << 8), difficulty, 'channel id of the server realm');
        assert.equal(heap[base + 0x2e], REALM_LOADS[difficulty]);
        assert.equal(slotName(heap, 500), 'Arcadia [Easy]', 'nothing else is touched');
    });
}

test('gateway mode: no write when the realm table is missing or found twice', () => {
    for (const bases of [[], [4000, 9000]]) {
        const { sandbox } = loadApp({ gateway: { ws: '/ws', difficulty: 1 } });
        const heap = sandbox.Module.HEAPU8;
        heap.set(Buffer.from('Arcadia [Easy]\0'), 500);
        bases.forEach((b) => writeRealmTable(heap, b));
        const before = Uint8Array.from(heap);
        assert.equal(sandbox.muKeepServerRealm(), false);
        assert.deepEqual(heap, before);
    }
    // A table that differs from the expected layout (slot 2 renamed) is left alone.
    const { sandbox } = loadApp({ gateway: { ws: '/ws', difficulty: 1 } });
    const heap = sandbox.Module.HEAPU8;
    writeRealmTable(heap, 4000);
    heap[4000 + 2 * REALM_STRIDE] = 0x42;
    const before = Uint8Array.from(heap);
    assert.equal(sandbox.muKeepServerRealm(), false);
    assert.deepEqual(heap, before);
});

test('gateway mode: the Server Realms tab shows only the server realm card', () => {
    const el = (cls) => ({ style: {}, textContent: 'x', classList: { contains: (c) => c === cls } });
    const classes = ['realm-easy', 'realm-medium', 'realm-hard', 'realm-fun-easy', 'realm-fun-medium', 'realm-fun-hard'];
    const cards = classes.map((c) => el(c));
    const title = el(), sub = el();
    const pane = {
        querySelectorAll: (q) => (q === '.mu-realm-card' ? cards : []),
        querySelector: (q) => ({ '.mu-section-title': title, '.mu-section-sub': sub })[q] || null,
    };
    loadApp({ gateway: { ws: '/ws', difficulty: 1 }, elements: { tabRealms: pane } });
    assert.deepEqual(cards.map((c) => c.style.display !== 'none'), [false, true, false, false, false, false]);
    assert.equal(title.textContent, 'Server Realm');
    assert.match(sub.textContent, /single realm/);
});

test('solo mode: the server list and the Server Realms tab are untouched', () => {
    const cards = [{ style: {}, classList: { contains: () => false } }];
    const pane = { querySelectorAll: () => cards, querySelector: () => null };
    const { sandbox } = loadApp({ gateway: null, elements: { tabRealms: pane } });
    assert.equal(sandbox.muKeepServerRealm, undefined);
    assert.equal(sandbox.Module.postRun, undefined);
    assert.equal(cards[0].style.display, undefined);
});

// ── Game asset pack from a CDN (MU_GATEWAY.assetUrl) ──────────────────────

const PACK = Uint8Array.from({ length: 300 }, (_, i) => (i * 7 + 3) & 0xFF);
const CDN_URL = `https://cdn.example/mu/assets/${'ab'.repeat(32)}/shell_login.data`;
const GATEWAY_PACK = `shell_login.data?t=${BUILD_VERSION}`;
const WITH_CDN = { ws: '/ws', assetUrl: CDN_URL, assetSize: PACK.length };

// A response streaming `bytes` in 100-byte chunks; `failAfter` chunks, then a
// network error; `cut` chunks, then a clean (early) end.
function packResponse(bytes, { status = 200, failAfter = -1, cut = -1 } = {}) {
    const chunks = [];
    for (let i = 0; i < bytes.length; i += 100) chunks.push(bytes.slice(i, i + 100));
    let i = 0;
    return new Response(new ReadableStream({
        pull(c) {
            if (i === failAfter) return c.error(new TypeError('network error'));
            if (i === cut || i >= chunks.length) return c.close();
            c.enqueue(chunks[i++]);
        },
    }), { status });
}

// Fetch stand-in for the CDN and the gateway; records every call.
function packFetch({ cdn, gateway = () => packResponse(PACK) }) {
    const calls = [];
    const fetchFn = (url, init) => {
        calls.push({ url, init });
        if (url === CDN_URL) return cdn(init);
        if (url === GATEWAY_PACK) return Promise.resolve(gateway(init));
        return Promise.reject(new Error(`unexpected fetch ${url}`));
    };
    return { calls, fetchFn };
}

// What the file packager in shell_login.js does: fetch(locateFile('shell_login.data')), read it all.
async function loadPack(sandbox) {
    const res = await sandbox.fetch(sandbox.Module.locateFile('shell_login.data', ''));
    assert.equal(res.ok, true);
    return { res, bytes: new Uint8Array(await res.arrayBuffer()) };
}

test('gateway mode with assetUrl: the pack comes from the CDN only', async () => {
    const { calls, fetchFn } = packFetch({ cdn: () => Promise.resolve(packResponse(PACK)) });
    const { sandbox } = loadApp({ gateway: WITH_CDN, assetFetch: fetchFn });
    assert.equal(sandbox.Module.locateFile('shell_login.data', ''), CDN_URL);
    assert.equal(sandbox.Module.locateFile('shell_login.wasm', ''), `shell_login.wasm?t=${BUILD_VERSION}`, 'other files unchanged');
    const { res, bytes } = await loadPack(sandbox);
    assert.deepEqual(Array.from(bytes), Array.from(PACK));
    assert.equal(res.headers.get('Content-Length'), String(PACK.length), 'progress uses the uncompressed size');
    assert.deepEqual(calls.map((c) => c.url), [CDN_URL], 'the gateway copy is not downloaded');
    assert.equal(calls[0].init.mode, 'cors');
    assert.equal(calls[0].init.credentials, 'omit');
    assert.equal(calls[0].init.referrerPolicy, 'no-referrer');
});

for (const [name, cdn] of [
    ['HTTP 404', () => Promise.resolve(packResponse(new Uint8Array(9), { status: 404 }))],
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
]) {
    test(`gateway mode with assetUrl: ${name} from the CDN falls back to the gateway copy`, async () => {
        const { calls, fetchFn } = packFetch({ cdn });
        const { sandbox } = loadApp({ gateway: WITH_CDN, assetFetch: fetchFn });
        const { bytes } = await loadPack(sandbox);
        assert.deepEqual(Array.from(bytes), Array.from(PACK));
        assert.deepEqual(calls.map((c) => c.url), [CDN_URL, GATEWAY_PACK]);
        assert.equal(calls[1].init.credentials, 'same-origin');
        assert.equal(calls[1].init.headers, undefined, 'a full download, no Range');
    });
}

for (const [name, opts] of [['breaks off', { failAfter: 2 }], ['ends short', { cut: 2 }]]) {
    test(`gateway mode with assetUrl: a CDN download that ${name} continues from the gateway at the same offset`, async () => {
        const { calls, fetchFn } = packFetch({
            cdn: () => Promise.resolve(packResponse(PACK, opts)),
            gateway: () => packResponse(PACK.slice(200), { status: 206 }),
        });
        const { sandbox } = loadApp({ gateway: WITH_CDN, assetFetch: fetchFn });
        const { bytes } = await loadPack(sandbox);
        assert.deepEqual(Array.from(bytes), Array.from(PACK));
        assert.deepEqual(calls.map((c) => c.url), [CDN_URL, GATEWAY_PACK]);
        assert.equal(calls[1].init.headers.Range, 'bytes=200-');
    });
}

test('gateway mode with assetUrl: a read error after the last byte ends the download (no Range from the end)', async () => {
    const { calls, fetchFn } = packFetch({ cdn: () => Promise.resolve(packResponse(PACK, { failAfter: 3 })) });
    const { sandbox } = loadApp({ gateway: WITH_CDN, assetFetch: fetchFn });
    const { bytes } = await loadPack(sandbox);
    assert.deepEqual(Array.from(bytes), Array.from(PACK));
    assert.deepEqual(calls.map((c) => c.url), [CDN_URL], 'the gateway is not asked for bytes=300-');
});

test('gateway mode with assetUrl: a gateway answer that ignores the Range header is trimmed', async () => {
    const { fetchFn } = packFetch({
        cdn: () => Promise.resolve(packResponse(PACK, { failAfter: 2 })),
        gateway: () => packResponse(PACK, { status: 200 }),
    });
    const { sandbox } = loadApp({ gateway: WITH_CDN, assetFetch: fetchFn });
    const { bytes } = await loadPack(sandbox);
    assert.deepEqual(Array.from(bytes), Array.from(PACK));
});

// Cache Storage stand-in: one Map per cache name (URL -> { bytes, headers }).
// While `gate` is set, put() waits for it before reading the body (a slow write).
function fakeCaches() {
    const api = {
        stores: new Map(),
        gate: null,
        open: async (name) => {
            if (!api.stores.has(name)) api.stores.set(name, new Map());
            const m = api.stores.get(name);
            return {
                put: async (key, res) => {
                    if (api.gate) await api.gate;
                    const bytes = new Uint8Array(await res.arrayBuffer());
                    m.set(String(key), { bytes, headers: res.headers });
                },
                match: async (key) => (m.has(String(key)) ? new Response(m.get(String(key)).bytes) : undefined),
                keys: async () => [...m.keys()].map((url) => ({ url })),
                delete: async (req) => m.delete(req.url),
            };
        },
    };
    return api;
}

// Runs web/sw.js with stub globals. ensure(url) posts ENSURE_OFFLINE_PACK and
// resolves with the OFFLINE_READY message the worker sends back.
function loadSw({ caches, fetch }) {
    const listeners = {};
    const messages = [];
    const self = {
        location: { origin: 'https://mu.example.org' },
        addEventListener: (type, fn) => { listeners[type] = fn; },
        skipWaiting() {},
        clients: { matchAll: async () => [{ postMessage: (m) => messages.push(m) }], claim: async () => {} },
    };
    const sandbox = { self, caches, fetch, URL, Response, AbortController, setTimeout, clearTimeout, console: { log() {}, warn() {}, error() {} } };
    vm.createContext(sandbox);
    vm.runInContext(SW_JS, sandbox, { filename: 'sw.js' });
    const ensure = async (url) => {
        let done;
        listeners.message({ data: { type: 'ENSURE_OFFLINE_PACK', url }, waitUntil: (p) => { done = p; } });
        await done;
        return messages[messages.length - 1];
    };
    return { listeners, ensure };
}

test('gateway mode with assetUrl: a first visit (no service worker control yet) caches its own download for the worker', async () => {
    const OLD_URL = CDN_URL.replace('ab'.repeat(32), 'cd'.repeat(32));
    const caches = fakeCaches();
    await (await caches.open('mu-asset-pack')).put(OLD_URL, new Response(new Uint8Array(3)));
    const store = caches.stores.get('mu-asset-pack');
    const posted = [];
    const active = { postMessage: (m) => posted.push({ m, cached: store.has(CDN_URL) }) };
    const navigator = { serviceWorker: { controller: null, ready: Promise.resolve({ active }), addEventListener() {} } };
    const { calls, fetchFn } = packFetch({ cdn: () => Promise.resolve(packResponse(PACK)) });
    const { sandbox } = loadApp({ gateway: WITH_CDN, assetFetch: fetchFn, navigator, caches });

    const { bytes } = await loadPack(sandbox);
    assert.deepEqual(Array.from(bytes), Array.from(PACK));
    sandbox.muEnsureOfflinePack(); // onRuntimeInitialized
    await sandbox.muAssetPackStored;
    await flush();
    assert.deepEqual(calls.map((c) => c.url), [CDN_URL], 'one CDN download');
    assert.deepEqual([...store.keys()], [CDN_URL], 'cached under its URL; the older pack is dropped');
    assert.deepEqual(Array.from(store.get(CDN_URL).bytes), Array.from(PACK));
    assert.equal(store.get(CDN_URL).headers.get('Content-Length'), String(PACK.length));
    assert.equal(posted.length, 1);
    assert.equal(posted[0].m.url, CDN_URL);
    assert.equal(posted[0].cached, true, 'the worker is asked only once the pack is cached');

    // The worker finds it there and does not download it again.
    const swFetches = [];
    const sw = loadSw({ caches, fetch: (u) => { swFetches.push(u); return Promise.reject(new TypeError('offline')); } });
    const msg = await sw.ensure(CDN_URL);
    assert.equal(msg.cached, true, msg.error);
    assert.equal(swFetches.length, 0, 'no second download');
});

test('gateway mode with assetUrl: a page the service worker controls leaves caching to the worker', async () => {
    const caches = fakeCaches();
    const navigator = { serviceWorker: { controller: { postMessage() {} }, addEventListener() {} } };
    const { fetchFn } = packFetch({ cdn: () => Promise.resolve(packResponse(PACK)) });
    const { sandbox } = loadApp({ gateway: WITH_CDN, assetFetch: fetchFn, navigator, caches });
    await loadPack(sandbox);
    assert.equal(caches.stores.size, 0);
    assert.equal(sandbox.muAssetPackStored, undefined);
});

test('service worker: ENSURE_OFFLINE_PACK waits for a pack write in progress instead of downloading again', async () => {
    const caches = fakeCaches();
    let release;
    caches.gate = new Promise((r) => { release = r; });
    const swFetches = [];
    const sw = loadSw({ caches, fetch: (req) => { swFetches.push(req); return Promise.resolve(packResponse(PACK)); } });
    let responded, kept;
    sw.listeners.fetch({ request: { method: 'GET', url: CDN_URL, mode: 'cors' }, respondWith: (p) => { responded = p; }, waitUntil: (p) => { kept = p; } });
    const res = await responded;
    assert.ok(kept && typeof kept.then === 'function', 'the background cache write keeps the worker alive');
    assert.deepEqual(Array.from(new Uint8Array(await res.arrayBuffer())), Array.from(PACK), 'the page gets the pack');

    const ready = sw.ensure(CDN_URL); // the cache write is still waiting
    await flush();
    release();
    const msg = await ready;
    assert.equal(msg.cached, true, msg.error);
    assert.equal(swFetches.length, 1, 'one download');
    assert.deepEqual(Array.from(caches.stores.get('mu-asset-pack').get(CDN_URL).bytes), Array.from(PACK));
});

test('service worker: gateway and Cloudflare (/cdn-cgi/) paths are never answered from the cache', () => {
    const sw = loadSw({ caches: fakeCaches(), fetch: () => Promise.reject(new Error('unexpected fetch')) });
    const handled = (pathname, mode = 'cors') => {
        let responded = false;
        sw.listeners.fetch({ request: { method: 'GET', url: 'https://mu.example.org' + pathname, mode }, respondWith: (p) => { responded = true; p.catch(() => {}); } });
        return responded;
    };
    for (const p of ['/api/session', '/ws', '/login.html', '/account.js', '/cdn-cgi/access/login/mu.example.org', '/cdn-cgi/access/logout']) {
        assert.equal(handled(p, p.endsWith('.html') || p.includes('/login/') ? 'navigate' : 'cors'), false, p);
    }
    assert.equal(handled('/style.css?v=x'), true, 'other assets still go through the cache');
});

test('gateway mode: no or an invalid assetUrl keeps the same-origin pack', () => {
    for (const gateway of [
        { ws: '/ws' },
        { ws: '/ws', assetUrl: CDN_URL.replace('https:', 'http:'), assetSize: 300 },
        { ws: '/ws', assetUrl: CDN_URL },                                   // no size
        { ws: '/ws', assetUrl: 'https://cdn.example/shell_login.data', assetSize: 300 },
    ]) {
        const { sandbox } = loadApp({ gateway });
        assert.equal(sandbox.Module.locateFile('shell_login.data', ''), GATEWAY_PACK, JSON.stringify(gateway));
        assert.equal(sandbox.muAssetUrl, undefined);
    }
});

test('the offline pack request names the CDN copy in gateway mode only', () => {
    const run = (gateway) => {
        const posted = [];
        const navigator = { serviceWorker: { controller: { postMessage: (m) => posted.push(m) }, addEventListener() {} } };
        const { sandbox } = loadApp({ gateway, navigator });
        sandbox.muEnsureOfflinePack();
        assert.equal(posted.length, 1);
        return posted[0];
    };
    const cdn = run(WITH_CDN);
    assert.equal(cdn.type, 'ENSURE_OFFLINE_PACK');
    assert.equal(cdn.url, CDN_URL);
    assert.deepEqual(Object.keys(run({ ws: '/ws' })), ['type'], 'gateway without a CDN: unchanged');
    assert.deepEqual(Object.keys(run(null)), ['type'], 'solo: unchanged');
});

test('solo mode: the pack URL is unchanged', () => {
    const { sandbox } = loadApp({ gateway: null });
    assert.equal(sandbox.Module.locateFile('shell_login.data', ''), GATEWAY_PACK);
    assert.equal(sandbox.muAssetUrl, undefined);
});

// ── Auto-attack: a press on the game ends it ─────────────────────────────────

function loadAuto(gateway) {
    const clicks = [];
    const btn = {
        classList: { toggle() {} },
        querySelector: () => null,
        addEventListener: (type, fn) => { if (type === 'click') clicks.push(fn); },
    };
    const app = loadApp({ gateway, elements: { muBtnAutoAttack: btn } });
    const calls = [];
    for (const name of ['_mu_auto_attack', '_mu_cursor', '_mu_rbutton']) {
        app.sandbox.Module[name] = (...args) => calls.push([name, ...args]);
    }
    const press = (id) => (app.docListeners.mousedown || [])
        .filter((l) => l.capture)
        .forEach((l) => l.fn({ target: { id } }));
    return { ...app, calls, press, clickAuto: () => clicks[0]({ preventDefault() {} }) };
}

for (const [mode, gateway] of [['solo', null], ['gateway', { ws: '/ws' }]]) {
    test(`${mode} mode: a press on the game ends Auto before the client sees it`, (t) => {
        const { sandbox, docListeners, calls, press, clickAuto } = loadAuto(gateway);
        t.after(() => sandbox.clearInterval(sandbox.muAutoAttackInterval));
        assert.equal((docListeners.mousedown || []).filter((l) => l.capture).length, 1,
            'one capture-phase mousedown listener on document');

        clickAuto();
        assert.equal(sandbox.muAutoAttackActive, true);
        assert.deepEqual(calls[0], ['_mu_auto_attack', 1]);
        assert.match(sandbox.document.getElementById('muBtnAutoAttack').title, /click the game/);

        press('canvas');
        assert.equal(sandbox.muAutoAttackActive, false);
        assert.deepEqual(calls.slice(-2), [['_mu_auto_attack', 0], ['_mu_rbutton', 0]]);
        assert.equal(sandbox.muAutoAttackInterval, null, 'the RMB loop stopped');
    });
}

test('presses outside the game, or with Auto off, change nothing', (t) => {
    const { sandbox, calls, press, clickAuto } = loadAuto(null);
    t.after(() => sandbox.clearInterval(sandbox.muAutoAttackInterval));

    press('canvas');
    assert.equal(calls.length, 0, 'Auto off: a press on the game is left alone');

    clickAuto();
    const before = calls.length;
    press('muBtnInfo');
    press('muTopBar');
    assert.equal(sandbox.muAutoAttackActive, true, 'presses elsewhere keep Auto on');
    assert.equal(calls.filter(([n, v]) => n === '_mu_auto_attack' && v === 0).length, 0);
    assert.ok(calls.slice(before).every(([n]) => n !== '_mu_auto_attack'));

    clickAuto();
    assert.equal(sandbox.muAutoAttackActive, false, 'the button still stops it');
});

// ── Font size for the screen (/config.ini before main() reads it) ────────────

const CONFIG_INI = fs.readFileSync(path.resolve(__dirname, '..', '..', 'src', 'client', 'Client', 'Config.ini'), 'utf8');

function fakeFs(files) {
    return {
        files,
        writes: 0,
        readFile(p, opts) {
            assert.equal(opts && opts.encoding, 'utf8'); // the object comes from the vm realm
            if (!(p in this.files)) { const e = new Error('ENOENT'); e.errno = 44; throw e; }
            return this.files[p];
        },
        writeFile(p, data) { this.writes++; this.files[p] = data; },
    };
}

function fakeStorage(init = {}) {
    const data = { ...init };
    return { data, getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v); }, removeItem: (k) => { delete data[k]; } };
}

// The [Font] entries of an ini text, as { key: value }; null without the section.
function fontSection(text) {
    let inFont = false, found = false;
    const out = {};
    for (const raw of text.split(/\r?\n/)) {
        const sec = /^\s*\[([^\]]*)\]/.exec(raw);
        if (sec) { inFont = sec[1].toLowerCase() === 'font'; found = found || inFont; continue; }
        const kv = /^\s*([^=;]+?)\s*=\s*(.*)$/.exec(raw);
        if (inFont && kv) {
            assert.ok(!(kv[1] in out), `${kv[1]} appears once`);
            out[kv[1]] = kv[2];
        }
    }
    return found ? out : null;
}

function loadFont({ ini = CONFIG_INI, saved, innerHeight = 1080, dpr = 1, barHeight = 40, fsMissing = false } = {}) {
    const FS = fsMissing ? undefined : fakeFs(ini == null ? {} : { '/config.ini': ini });
    const localStorage = fakeStorage(saved == null ? {} : { muFontHeight: saved });
    const app = loadApp({
        gateway: null,
        elements: { muTopBar: { offsetHeight: barHeight } },
        globals: { FS, localStorage, innerHeight, devicePixelRatio: dpr },
    });
    return { ...app, FS, localStorage };
}

test('muTuneFont runs first in onRuntimeInitialized', () => {
    const { sandbox } = loadFont();
    const order = [];
    for (const name of ['muTuneFont', 'finishPreloader', 'muInstallTopBar', 'muInstallKeys', 'muInstallTouch',
        'muInstallPad', 'muInstallAudio', 'muEnsureOfflinePack']) {
        sandbox[name] = () => order.push(name);
    }
    sandbox.Module.onRuntimeInitialized();
    assert.equal(order[0], 'muTuneFont');
    assert.ok(order.length > 1);
});

test('muTuneFont scales FontHeight to the canvas and turns on antialiasing', () => {
    for (const [innerHeight, dpr, barHeight, want] of [
        [1080, 1, 40, 22],   // 1040 / 48 = 21.7
        [768, 1, 40, 16],    // 15.2: never below the shipped 16
        [1080, 2, 40, 25],   // 43: capped at the client's 25
        [1440, 1.25, 60, 25], // 35.9
        [900, 1.5, 0, 25],   // 28.1
        [960, 1, 0, 20],
    ]) {
        const { sandbox, FS } = loadFont({ innerHeight, dpr, barHeight });
        sandbox.muTuneFont();
        const out = FS.files['/config.ini'];
        const font = fontSection(out);
        assert.equal(font.FontHeight, String(want), `${innerHeight}x${dpr} bar ${barHeight}`);
        assert.equal(font.FontQuality, '4');
        assert.equal(font.FontName, 'Arial', 'other keys untouched');
        assert.equal(font.FontBold, '0');
        // Only those two lines change.
        const a = CONFIG_INI.split('\n'), b = out.split('\n');
        assert.equal(b.length, a.length);
        assert.deepEqual(a.map((l, i) => (l === b[i] ? null : i)).filter((i) => i !== null).map((i) => b[i].split('=')[0]).sort(),
            want === 16 ? ['FontQuality'] : ['FontHeight', 'FontQuality']);
    }
});

test('muTuneFont uses the size saved from Options > Font', () => {
    for (const [saved, want] of [['12', '12'], ['25', '25'], ['1', '1'], ['0', '22'], ['26', '22'], ['abc', '22'], ['14.5', '22']]) {
        const { sandbox, FS } = loadFont({ saved });
        sandbox.muTuneFont();
        assert.equal(fontSection(FS.files['/config.ini']).FontHeight, want, `saved ${saved}`);
    }
});

test('muTuneFont adds missing keys and a missing [Font] section', () => {
    // Keys missing, [Font] not last, CRLF line endings.
    const crlf = '[Window]\r\nResolution=4\r\n[Font]\r\nFontName=Tahoma\r\n\r\n[MiniMap]\r\nAlpha=6\r\n';
    let { sandbox, FS } = loadFont({ ini: crlf });
    sandbox.muTuneFont();
    let out = FS.files['/config.ini'];
    assert.equal(out, '[Window]\r\nResolution=4\r\n[Font]\r\nFontName=Tahoma\r\nFontHeight=22\r\nFontQuality=4\r\n\r\n[MiniMap]\r\nAlpha=6\r\n');

    // No [Font] at all: a new section keeps the binary's Arial face.
    ({ sandbox, FS } = loadFont({ ini: '[Window]\nResolution=4\n' }));
    sandbox.muTuneFont();
    out = FS.files['/config.ini'];
    assert.deepEqual(fontSection(out), { FontName: 'Arial', FontHeight: '22', FontQuality: '4' });
    assert.ok(out.startsWith('[Window]\nResolution=4\n[Font]\n'));
    assert.ok(out.endsWith('\n'));

    // Case-insensitive section and key names, like the client's ini reader.
    ({ sandbox, FS } = loadFont({ ini: '[font]\nfontheight=9\nfontquality=3\n' }));
    sandbox.muTuneFont();
    assert.equal(FS.files['/config.ini'], '[font]\nFontHeight=22\nFontQuality=4\n');
});

test('muTuneFont does nothing harmful without FS or /config.ini', () => {
    let { sandbox, FS, winListeners } = loadFont({ fsMissing: true });
    assert.doesNotThrow(() => sandbox.muTuneFont());
    assert.equal(winListeners.pagehide, undefined);

    ({ sandbox, FS } = loadFont({ ini: null }));
    assert.doesNotThrow(() => sandbox.muTuneFont());
    assert.equal(FS.writes, 0, 'no file is created');
    assert.deepEqual(FS.files, {});
});

test('Options > Font changes are kept across loads; the automatic size is not pinned', () => {
    const { sandbox, FS, localStorage, winListeners, docListeners } = loadFont();
    sandbox.muTuneFont();
    sandbox.muTuneFont(); // listeners are installed once
    assert.equal(winListeners.pagehide.length, 1);
    const hide = () => winListeners.pagehide[0].fn({});

    hide();
    assert.deepEqual(localStorage.data, {}, 'unchanged automatic size is not saved');

    // The client's CUserSettings::SetFont rewrites [Font] in /config.ini.
    FS.files['/config.ini'] = FS.files['/config.ini'].replace('FontHeight=22', 'FontHeight=18');
    hide();
    assert.equal(localStorage.data.muFontHeight, '18');

    FS.files['/config.ini'] = FS.files['/config.ini'].replace('FontHeight=18', 'FontHeight=20');
    sandbox.document.visibilityState = 'visible';
    docListeners.visibilitychange.forEach((l) => l.fn({}));
    assert.equal(localStorage.data.muFontHeight, '18', 'visible: not saved');
    sandbox.document.visibilityState = 'hidden';
    docListeners.visibilitychange.forEach((l) => l.fn({}));
    assert.equal(localStorage.data.muFontHeight, '20', 'hidden: saved');

    // A missing file at page hide does not throw nor drop the saved size.
    delete FS.files['/config.ini'];
    assert.doesNotThrow(hide);
    assert.equal(localStorage.data.muFontHeight, '20');

    // Next load uses it.
    const next = loadFont({ saved: localStorage.data.muFontHeight });
    next.sandbox.muTuneFont();
    assert.equal(fontSection(next.FS.files['/config.ini']).FontHeight, '20');
});
