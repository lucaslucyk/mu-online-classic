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

const proto = require('./lib/mu-protocol.cjs');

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
    _text(s) { this.onmessage && this.onmessage({ data: s }); } // the gateway's keepalive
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

// Fake timers for the page: setTimeout/clearTimeout/Date.now of the sandbox.
// Nothing runs until tick(ms); Date.now starts at the real time and moves only with tick.
function fakeClock() {
    const base = Date.now();
    let offset = 0;
    let seq = 0;
    const timers = new Map(); // id -> { at, fn, args }
    const now = () => base + offset;
    const clock = {
        now,
        setTimeout: (fn, ms, ...args) => { timers.set(++seq, { at: now() + Math.max(0, Number(ms) || 0), fn, args }); return seq; },
        clearTimeout: (id) => { timers.delete(id); },
        pending: () => timers.size,
        // Runs every timer due within `ms` from now, in order, then moves the clock to the end.
        tick(ms = 0) {
            const until = now() + ms;
            for (;;) {
                let next = null;
                for (const [id, t] of timers) if (t.at <= until && (!next || t.at < next[1].at)) next = [id, t];
                if (!next) break;
                timers.delete(next[0]);
                offset += Math.max(0, next[1].at - now());
                next[1].fn(...next[1].args);
            }
            offset += Math.max(0, until - now());
        },
    };
    clock.Date = class extends Date {};
    clock.Date.now = now;
    return clock;
}

// Minimal DOM elements: appendChild registers an element with an id for getElementById.
function fakeElement(tagName, elements) {
    const classes = new Set();
    return {
        tagName, style: {}, attributes: {}, children: [], parentNode: null, textContent: '', listeners: {},
        classList: {
            add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c),
            toggle: (c, on) => ((on === undefined ? !classes.has(c) : on) ? classes.add(c) : classes.delete(c)),
        },
        addEventListener(type, fn) { this.listeners[type] = fn; },
        setAttribute(k, v) { this.attributes[k] = String(v); },
        appendChild(c) { c.parentNode = this; this.children.push(c); if (c.id) elements[c.id] = c; return c; },
        removeChild(c) {
            this.children = this.children.filter((x) => x !== c);
            c.parentNode = null;
            if (c.id && elements[c.id] === c) delete elements[c.id];
            return c;
        },
    };
}

// `assetFetch(url, init)` answers every fetch but /api/session and /healthz (the asset tests).
// `sessionFetch(init)` answers /api/session (default: a response with `sessionStatus`).
// `healthFetch(init)` answers /healthz (default: 503 {ok:false}).
// `docListeners` / `winListeners` record addEventListener calls as { fn, capture };
// `clock` drives the page's setTimeout and Date.now (fakeClock);
// `globals` adds or overrides sandbox globals (FS, innerHeight, localStorage, ...).
function loadApp({ gateway, sessionStatus = 200, sessionFetch, assetFetch, healthFetch, navigator = {}, caches, elements = {}, globals = {} }) {
    FakeWebSocket.instances = [];
    const clock = fakeClock();
    const docListeners = {};
    const winListeners = {};
    const record = (into) => (type, fn, capture) => { (into[type] = into[type] || []).push({ fn, capture: !!capture }); };
    const workers = [];
    const fetches = [];
    const sandbox = {
        console: { log() {}, warn() {}, error() {} },
        setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, Date: clock.Date, setInterval, clearInterval, URL, URLSearchParams, Uint8Array, Promise, ReadableStream, Response,
        location: {
            protocol: 'https:', host: 'mu.example.org', hostname: 'mu.example.org', search: '',
            replace(u) { sandbox.redirectedTo = u; },
            reload() { sandbox.reloaded = true; sandbox.reloads = (sandbox.reloads || 0) + 1; },
        },
        document: {
            readyState: 'complete',
            body: fakeElement('body', elements),
            createElement: (tag) => fakeElement(tag, elements),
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
            if (url === '/healthz') {
                if (healthFetch) return healthFetch(init);
                return Promise.resolve({ type: 'basic', status: 503, ok: false, json: async () => ({ ok: false }) });
            }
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
    return { sandbox, workers, fetches, pushes, docListeners, winListeners, clock, elements };
}

const flush = () => new Promise((r) => setImmediate(r));

test('realm badge and Info card show MU_GATEWAY.expRate instead of the preset rate', () => {
    const badgeElements = () => ({
        muRealmLabel: { textContent: '' },
        muRealmBadge: { className: '', title: '' },
    });
    const card = { textContent: '100x EXP Rate • Classic' };
    let elements = badgeElements();
    let { sandbox } = loadApp({ gateway: { ws: '/ws', difficulty: 1, expRate: 300 }, elements });
    assert.equal(elements.muRealmLabel.textContent, 'VALHALLA [MED] (300x)');
    assert.equal(elements.muRealmBadge.className, 'mu-realm-badge realm-medium');
    assert.match(elements.muRealmBadge.title, /^Server Realm: Valhalla \[Medium\] \(300x EXP Rate, 100% Drops/);
    const asked = [];
    sandbox.document.querySelector = (sel) => { asked.push(sel); return card; };
    sandbox.muUpdateRealmBadge(1);
    assert.deepEqual(asked, ['.mu-realm-card.realm-medium .mu-realm-rate']);
    assert.equal(card.textContent, '300x EXP Rate • Classic');
    sandbox.muUpdateRealmBadge(2); // another realm keeps its preset rate
    assert.equal(elements.muRealmLabel.textContent, 'ASGARD [HARD] (30x)');
    assert.equal(asked.length, 1, 'only the server realm card is changed');

    elements = badgeElements();
    loadApp({ gateway: { ws: '/ws', difficulty: 1 }, elements });
    assert.equal(elements.muRealmLabel.textContent, 'VALHALLA [MED] (100x)', 'no expRate: the preset rate');
});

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
        const { sandbox, pushes, clock, fetches, elements } = loadApp({ gateway: { ws: '/ws' } });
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
        clock.tick(0);
        assert.deepEqual(pushes, ['disconnect', 'disconnect', 'disconnect', 'disconnect'], 'each attempt fails with FD_CLOSE');
        bridge.send(new Uint8Array([0xC1, 3, 1])); // ignored, no socket

        // No auto-recovery: the server decided, only a reload starts again.
        clock.tick(60000);
        await settle();
        assert.equal(healthPolls(fetches), 0, 'no /healthz polling');
        assert.equal(elements.muReconnect, undefined, 'no reconnect box');
        assert.ok(elements.muSessionEnded, 'the terminal overlay');
        assert.equal(sandbox.reloaded, undefined);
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

// ── Auto-recovery after a server restart or a lost connection ──────────────

const HEALTH_UP = { type: 'basic', status: 200, ok: true, json: async () => ({ ok: true }) };
const HEALTH_DOWN = { type: 'basic', status: 503, ok: false, json: async () => ({ ok: false }) };
const HEALTH_LOGIN = { type: 'opaqueredirect', status: 0, ok: false };

// /healthz stand-in: the answers in order, the last one repeated; records each init.
function healthAnswers(...answers) {
    const inits = [];
    const fn = (init) => {
        inits.push(init);
        const a = answers[Math.min(inits.length - 1, answers.length - 1)];
        return typeof a === 'function' ? a() : Promise.resolve(a);
    };
    return { inits, fn };
}

const healthPolls = (fetches) => fetches.filter((u) => u === '/healthz').length;
const settle = async () => { for (let i = 0; i < 5; i++) await flush(); };

// Connects, opens (unless `open` is false) and closes the socket from the server side.
function serverClose(sandbox, code, reason = '', open = true) {
    const bridge = sandbox.soloBridge;
    bridge.flushQueue();
    bridge.connect(0);
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    if (open) ws._open();
    ws._close(code, reason);
    return ws;
}

const RESTART_MSG = 'Server restarting - reconnecting automatically...';
const LOST_MSG = 'Connection lost - reconnecting automatically...';

for (const [code, reason] of [[1001, 'Server is shutting down'], [1006, ''], [1011, ''], [1012, ''], [4003, 'Disconnected by the server']]) {
    test(`gateway mode: close ${code} waits for /healthz and reloads once the server is back`, async () => {
        const health = healthAnswers(HEALTH_DOWN, () => Promise.reject(new TypeError('Failed to fetch')), HEALTH_UP);
        const toasts = [];
        const { sandbox, fetches, pushes, clock, elements } = loadApp({ gateway: { ws: '/ws' }, healthFetch: health.fn });
        sandbox.muShowToast = (m) => toasts.push(m);
        serverClose(sandbox, code, reason);
        assert.deepEqual(pushes, ['disconnect'], 'the client still sees FD_CLOSE');

        const box = elements.muReconnect;
        assert.ok(box, 'reconnect box shown');
        assert.match(box.className, /\bmu-toast\b/);
        assert.equal(box.children[0].textContent, code === 1001 ? RESTART_MSG : LOST_MSG, 'only 1001 says the server restarts');
        assert.equal(box.children[1].textContent, 'Reload now');
        assert.equal(toasts.length, 0, 'no generic "Disconnected" toast on top of it');

        clock.tick(2999);
        await settle();
        assert.equal(healthPolls(fetches), 0, 'the first poll comes after 3 s');
        clock.tick(1);
        await settle();
        assert.equal(healthPolls(fetches), 1);
        assert.equal(health.inits[0].cache, 'no-store');
        assert.equal(health.inits[0].redirect, 'manual');
        assert.equal(health.inits[0].credentials, 'same-origin');
        assert.equal(sandbox.reloaded, undefined, '503: keeps waiting');

        clock.tick(3000);
        await settle();
        assert.equal(healthPolls(fetches), 2);
        assert.equal(sandbox.reloaded, undefined, 'network error: keeps waiting');

        clock.tick(3000);
        await settle();
        assert.equal(healthPolls(fetches), 3);
        assert.equal(sandbox.reloads, 1, '200 {ok:true}: reloaded');

        clock.tick(60000);
        await settle();
        assert.equal(healthPolls(fetches), 3, 'polling stopped');
        assert.equal(sandbox.reloads, 1, 'reloaded once');
        assert.equal(clock.pending(), 0);

        // The Reload now button reloads at once.
        box.children[1].onclick();
        assert.equal(sandbox.reloads, 2);
    });
}

test('gateway mode: one recovery loop at a time; a socket that opens again ends it', async () => {
    const { sandbox, fetches, clock, elements } = loadApp({ gateway: { ws: '/ws' } }); // /healthz: 503
    serverClose(sandbox, 1001, 'Server is shutting down');
    // The client's own reconnect (typed login) retries while the server is down.
    serverClose(sandbox, 1006, '', false);
    serverClose(sandbox, 1006, '', false);
    clock.tick(3000);
    await settle();
    assert.equal(healthPolls(fetches), 1, 'one poll per 3 s, not one per close');
    assert.equal(clock.pending(), 1);

    // Its next attempt gets through: no reload needed.
    sandbox.soloBridge.connect(0);
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    ws._open();
    assert.equal(elements.muReconnect, undefined, 'box removed');
    assert.equal(clock.pending(), 1, 'no poll pending, only the half-open check');
    for (let i = 0; i < 6; i++) {
        clock.tick(10000);
        ws._text('k');
        await settle();
    }
    assert.equal(healthPolls(fetches), 1);
    assert.equal(sandbox.reloaded, undefined);
});

test('gateway mode: a socket refused while the server is healthy never turns into a reload loop', async () => {
    const health = healthAnswers(HEALTH_UP, HEALTH_UP, HEALTH_DOWN, HEALTH_UP);
    const { sandbox, fetches, clock } = loadApp({ gateway: { ws: '/ws' }, healthFetch: health.fn });
    serverClose(sandbox, 1006, '', false); // never opened (rate limit, proxy, ...)
    for (let i = 0; i < 2; i++) {
        clock.tick(3000);
        await settle();
    }
    assert.equal(healthPolls(fetches), 2);
    assert.equal(sandbox.reloaded, undefined, 'healthy and never connected: no reload');
    clock.tick(3000);
    await settle();
    clock.tick(3000);
    await settle();
    assert.equal(sandbox.reloads, 1, 'after a poll saw the server down, its return reloads');
});

test('gateway mode: an Access redirect of /healthz reloads the page', async () => {
    const health = healthAnswers(HEALTH_LOGIN);
    const { sandbox, fetches, clock } = loadApp({ gateway: { ws: '/ws' }, healthFetch: health.fn, globals: { sessionStorage: fakeSessionStorage() } });
    serverClose(sandbox, 1001, 'Server is shutting down');
    clock.tick(3000);
    await settle();
    assert.equal(sandbox.reloads, 1);
    clock.tick(60000);
    await settle();
    assert.equal(healthPolls(fetches), 1, 'polling stopped');
    assert.equal(sandbox.reloads, 1);
});

test('gateway mode: the recovery gives up after 10 minutes and keeps the Reload button', async () => {
    const { sandbox, fetches, clock, elements } = loadApp({ gateway: { ws: '/ws' } }); // /healthz: 503
    serverClose(sandbox, 1006);
    for (let i = 0; i < 210; i++) {
        clock.tick(3000);
        await settle();
    }
    assert.equal(healthPolls(fetches), 200, 'polls every 3 s for 10 minutes');
    assert.equal(clock.pending(), 0, 'then stops');
    const box = elements.muReconnect;
    assert.match(box.children[0].textContent, /did not come back/);
    assert.equal(box.children[1].textContent, 'Reload now');
    assert.equal(sandbox.reloaded, undefined);

    // A later close does not start another loop.
    serverClose(sandbox, 1006, '', false);
    clock.tick(60000);
    await settle();
    assert.equal(healthPolls(fetches), 200);
});

test('gateway mode: 4003 (the GameServer ended the session) recovers; other non-terminal 4xxx only toast; 1000 from elsewhere recovers', async () => {
    // 4003 reaching onclose: the client did not expect it (its own Switch server /
    // GM disconnect close the socket first), so the page reloads once healthy.
    let app = loadApp({ gateway: { ws: '/ws' }, healthFetch: healthAnswers(HEALTH_UP).fn });
    let toasts = [];
    app.sandbox.muShowToast = (m) => toasts.push(m);
    serverClose(app.sandbox, 4003, 'Disconnected by the server');
    assert.equal(app.elements.muReconnect.children[0].textContent, LOST_MSG);
    assert.equal(app.elements.muSessionEnded, undefined, 'not terminal');
    app.clock.tick(3000);
    await settle();
    assert.equal(healthPolls(app.fetches), 1);
    assert.equal(app.sandbox.reloads, 1, 'reloaded: the new page logs in again');
    assert.deepEqual(toasts, []);

    // A 4003 for a socket that never opened (refused at once): no reload while healthy.
    app = loadApp({ gateway: { ws: '/ws' }, healthFetch: healthAnswers(HEALTH_UP).fn });
    serverClose(app.sandbox, 4003, 'Disconnected by the server', false);
    app.clock.tick(6000);
    await settle();
    assert.equal(app.sandbox.reloaded, undefined);

    // An unknown 4xxx (no such code today): a toast, no polling.
    app = loadApp({ gateway: { ws: '/ws' } });
    toasts = [];
    app.sandbox.muShowToast = (m) => toasts.push(m);
    serverClose(app.sandbox, 4005, 'Something else');
    app.clock.tick(60000);
    await settle();
    assert.equal(healthPolls(app.fetches), 0);
    assert.deepEqual(toasts, ['Disconnected: Something else']);

    // A 1000 on the current socket did not come from this page (its own closes bump gen).
    app = loadApp({ gateway: { ws: '/ws' } });
    serverClose(app.sandbox, 1000);
    app.clock.tick(3000);
    await settle();
    assert.equal(healthPolls(app.fetches), 1);
});

test('gateway mode: intentional closes (disconnect, exit, logout) never start a recovery', async () => {
    // The client closes its socket (logout to the server list, character select, ...).
    let app = loadApp({ gateway: { ws: '/ws' } });
    let bridge = app.sandbox.soloBridge;
    bridge.flushQueue();
    bridge.connect(0);
    let ws = FakeWebSocket.instances[0];
    ws._open();
    bridge.disconnect();
    ws._close(1000, 'Client disconnect');
    app.clock.tick(60000);
    await settle();
    assert.equal(healthPolls(app.fetches), 0, 'disconnect');
    assert.equal(app.elements.muReconnect, undefined);

    // Logged out from the account page: the gateway kicks with 4000.
    app = loadApp({ gateway: { ws: '/ws' } });
    serverClose(app.sandbox, 4000, 'Logged out');
    app.clock.tick(60000);
    await settle();
    assert.equal(healthPolls(app.fetches), 0, 'logout');

    // Exit: reloads after the close, once, without polling.
    app = loadApp({ gateway: { ws: '/ws' } });
    bridge = app.sandbox.soloBridge;
    bridge.flushQueue();
    bridge.connect(0);
    ws = FakeWebSocket.instances[0];
    ws._open();
    app.sandbox.soloExitGame();
    ws._close(1006, '');
    bridge.connect(0); // the client may still try while the page reloads
    FakeWebSocket.instances[1]._close(1006, '');
    app.clock.tick(60000);
    await settle();
    assert.equal(healthPolls(app.fetches), 0, 'exit');
    assert.equal(app.elements.muReconnect, undefined);
    assert.equal(app.sandbox.reloads, 1);
});

for (const event of ['pagehide', 'beforeunload']) {
    test(`gateway mode: a close after ${event} (the page is unloading) starts no recovery`, async () => {
        const { sandbox, fetches, clock, elements, winListeners } = loadApp({ gateway: { ws: '/ws' } });
        const bridge = sandbox.soloBridge;
        bridge.flushQueue();
        bridge.connect(0);
        const ws = FakeWebSocket.instances[0];
        ws._open();
        winListeners[event].forEach((l) => l.fn({}));
        ws._close(1001, 'Going away');
        clock.tick(60000);
        await settle();
        assert.equal(healthPolls(fetches), 0);
        assert.equal(elements.muReconnect, undefined);
        assert.equal(sandbox.reloaded, undefined);
    });
}

test('gateway mode: pagehide pauses a running recovery; a bfcache restore resumes it', async () => {
    const { sandbox, fetches, clock, winListeners } = loadApp({ gateway: { ws: '/ws' }, healthFetch: healthAnswers(HEALTH_UP).fn });
    serverClose(sandbox, 1001, 'Server is shutting down');
    winListeners.pagehide.forEach((l) => l.fn({ persisted: true }));
    clock.tick(60000);
    await settle();
    assert.equal(healthPolls(fetches), 0, 'paused');
    winListeners.pageshow.forEach((l) => l.fn({ persisted: true }));
    clock.tick(3000);
    await settle();
    assert.equal(healthPolls(fetches), 1);
    assert.equal(sandbox.reloads, 1);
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
    const { sandbox, clock } = loadApp({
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
    sessionStorage.map.set('muSessionReloadAt', String(clock.now() - 61000));
    await dropSocket(sandbox);
    assert.equal(sandbox.reloaded, true);
});

test('gateway mode: a network error of the session check reloads only after a socket close that starts no recovery', async () => {
    const sessionStorage = fakeSessionStorage();
    const { sandbox } = loadApp({
        gateway: { ws: '/ws' },
        sessionFetch: () => Promise.reject(new TypeError('Failed to fetch')),
        globals: { sessionStorage },
    });
    await flush();
    assert.equal(sandbox.reloaded, undefined, 'not on page load');
    serverClose(sandbox, 4005, 'Something else'); // a toast, no recovery
    await flush();
    assert.equal(sandbox.reloaded, true, 'after the socket closed');
});

test('gateway mode: a network error of the session check never reloads while a recovery runs; pollHealth decides', async () => {
    const sessionStorage = fakeSessionStorage();
    const health = healthAnswers(HEALTH_DOWN, HEALTH_UP);
    const { sandbox, clock, elements } = loadApp({
        gateway: { ws: '/ws' },
        sessionFetch: () => Promise.reject(new TypeError('Failed to fetch')),
        healthFetch: health.fn,
        globals: { sessionStorage },
    });
    await dropSocket(sandbox); // 1006: the recovery starts
    await settle();
    assert.equal(sandbox.reloaded, undefined, 'no reload from the session check');
    assert.ok(elements.muReconnect);
    clock.tick(3000);
    await settle();
    assert.equal(sandbox.reloaded, undefined, '/healthz down: keeps waiting');
    clock.tick(3000);
    await settle();
    assert.equal(sandbox.reloads, 1, 'reloaded by the recovery once the server is up');
});

test('gateway mode: offline (navigator.onLine false), a failed session check never reloads', async () => {
    const sessionStorage = fakeSessionStorage();
    const { sandbox } = loadApp({
        gateway: { ws: '/ws' },
        sessionFetch: () => Promise.reject(new TypeError('Failed to fetch')),
        navigator: { onLine: false },
        globals: { sessionStorage },
    });
    serverClose(sandbox, 4005, 'Something else'); // no recovery either
    await settle();
    assert.equal(sandbox.reloaded, undefined);
});

// ── Half-open sockets ──────────────────────────────────────────────────────

test('gateway mode: an open socket silent for 45 s is closed and recovered; keepalives and data keep it', async () => {
    const health = healthAnswers(HEALTH_UP);
    const { sandbox, clock, pushes, fetches, elements } = loadApp({ gateway: { ws: '/ws' }, healthFetch: health.fn });
    const bridge = sandbox.soloBridge;
    bridge.flushQueue();
    bridge.connect(0);
    const ws = FakeWebSocket.instances[0];
    assert.equal(clock.pending(), 0, 'no check before the socket opens');
    ws._open();

    // Text keepalives and game data both count; text is not passed to the client.
    for (let i = 0; i < 5; i++) {
        clock.tick(20000);
        if (i % 2) ws._message([0xC1, 3, 1]); else ws._text('k');
    }
    assert.equal(ws.closedWith, null, '100 s with a message every 20 s: still open');
    assert.deepEqual(pushes.map((p) => Array.from(p)), [[0xC1, 3, 1], [0xC1, 3, 1]], 'only binary data reaches the client');
    assert.equal(elements.muReconnect, undefined);

    // Then nothing: closed at the first check (every 5 s since the open) 45 s or more after the last message.
    clock.tick(44999);
    assert.equal(ws.closedWith, null, 'not before 45 s');
    clock.tick(1);
    assert.deepEqual(ws.closedWith, [1000, 'No data from the server']);
    assert.equal(pushes[pushes.length - 1], 'disconnect', 'the client sees FD_CLOSE');
    assert.equal(elements.muReconnect.children[0].textContent, LOST_MSG);
    assert.equal(clock.pending(), 1, 'only the /healthz poll');

    // The browser's close event for it comes later and is ignored.
    const n = pushes.length;
    ws._close(1006, '');
    assert.equal(pushes.length, n);

    clock.tick(3000);
    await settle();
    assert.equal(healthPolls(fetches), 1);
    assert.equal(sandbox.reloads, 1, 'reloaded once the server answers');
});

test('gateway mode: the half-open check stops with the socket (disconnect, close)', () => {
    const { sandbox, clock, pushes } = loadApp({ gateway: { ws: '/ws' } });
    const bridge = sandbox.soloBridge;
    bridge.flushQueue();
    bridge.connect(0);
    FakeWebSocket.instances[0]._open();
    bridge.disconnect();
    assert.equal(clock.pending(), 0, 'disconnect');
    bridge.connect(0);
    const ws = FakeWebSocket.instances[1];
    ws._open();
    ws._close(4001, 'x');
    assert.equal(clock.pending(), 0, 'close');
    clock.tick(120000);
    assert.deepEqual(pushes, ['disconnect']);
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
    assert.match(workers[0].url, /^server_worker\.js\?v=login133$/);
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

// ── Auto-attack (F9) and the Command window (D) ─────────────────────────────

// The client's globals that web/app.js reads (section 4b, window.muGame).
const GAME = {
    sceneFlag: 8533168, selectedCharacter: 8535204, characters: 11153176, hero: 11153184,
    inputEnable: 8633064, guildInput: 16787000, imeMode: 16787001, goldInput: 16787002,
    errorMessage: 16647312, inputText: 16788448, inputIndex: 16787004, inputLength: 16788400,
    whisperOn: 8533980,
};
const ENTITY = 916;
const ENTITY_TABLE = 12000000; // where the fake heap keeps the 400 entities

// A client heap big enough for those addresses, in the world, with the hero
// at entity 0. put(i, { name, index }) adds a player at entity i.
function fakeGameHeap(M) {
    const heap = new Uint8Array(17 * 1024 * 1024);
    const dv = new DataView(heap.buffer);
    M.HEAPU8 = heap;
    dv.setInt32(GAME.sceneFlag, 5, true);
    dv.setInt32(GAME.selectedCharacter, -1, true);
    dv.setUint32(GAME.characters, ENTITY_TABLE, true);
    dv.setUint32(GAME.hero, ENTITY_TABLE, true);
    const put = (i, { name, index, kind = 1, model = 390 }) => {
        const e = ENTITY_TABLE + i * ENTITY;
        heap[e] = 1;
        dv.setInt16(e + 2, model, true);
        heap[e + 132] = kind;
        heap.fill(0, e + 449, e + 449 + 11);
        for (let k = 0; k < name.length; k++) heap[e + 449 + k] = name.charCodeAt(k);
        dv.setUint16(e + 476, index, true);
    };
    put(0, { name: 'Me', index: 9000 });
    return {
        heap, dv, put,
        hover: (i) => dv.setInt32(GAME.selectedCharacter, i, true),
        set: (field, v) => dv.setInt32(GAME[field], v, true),
        get: (field) => dv.getInt32(GAME[field], true),
        text: (at, n) => { let s = ''; for (let k = 0; k < n && heap[at + k]; k++) s += String.fromCharCode(heap[at + k]); return s; },
    };
}

// Auto (web/app.js section 4b) runs right before each frame (section 9), so
// these tests drive it with the fake screen of loadFrames.
function loadAuto({ gateway = null } = {}) {
    const clicks = [];
    const btn = {
        classList: { toggle() {} },
        querySelector: () => null,
        addEventListener: (type, fn) => { if (type === 'click') clicks.push(fn); },
    };
    const text = { textContent: 'Auto' };
    const lockClicks = [];
    const lockBtn = {
        classList: { toggle() {} },
        setAttribute() {},
        addEventListener: (type, fn) => { if (type === 'click') lockClicks.push(fn); },
    };
    const lockText = { textContent: 'Lock' };
    const canvasEl = { id: 'canvas', style: {}, addEventListener() {} };
    const workers = [];
    class PumpURL extends URL {
        static createObjectURL() { return 'blob:pump'; }
        static revokeObjectURL() {}
    }
    const f = loadFrames({
        gateway,
        elements: { muBtnAutoAttack: btn, muAutoAttackText: text, muBtnMouseLock: lockBtn, muMouseLockText: lockText, canvas: canvasEl },
        globals: {
            Blob: class { constructor(parts) { this.parts = parts; } },
            URL: PumpURL,
            Worker: class {
                constructor(url) { this.url = url; this.terminated = false; workers.push(this); }
                postMessage() {}
                terminate() { this.terminated = true; }
            },
        },
    });
    const calls = [];
    for (const name of ['_mu_auto_attack', '_mu_cursor', '_mu_rbutton']) {
        f.sandbox.Module[name] = (...args) => calls.push([name, ...args]);
    }
    const lbutton = [];
    f.sandbox.Module._mu_lbutton = (down) => lbutton.push(down);
    const game = fakeGameHeap(f.sandbox.Module);
    const event = (ev) => ({
        buttons: 0, stopped: false, prevented: false, immediate: false,
        stopPropagation() { this.stopped = true; },
        stopImmediatePropagation() { this.immediate = true; this.stopped = true; },
        preventDefault() { this.prevented = true; },
        ...ev,
    });
    const fire = (into, type, ev) => {
        const e = event({ type, ...ev });
        (into[type] || []).filter((l) => l.capture || type === 'blur').forEach((l) => l.fn(e));
        return e;
    };
    // The canvas below a 40 px top bar, shown at 1280x960: twice the 640x480 layout.
    const canvas = { id: 'canvas', getBoundingClientRect: () => ({ left: 0, top: 40, width: 1280, height: 960 }) };
    const onGame = (type, ev = {}) => fire(f.docListeners, type, { target: canvas, ...ev });
    const onBar = (type, ev = {}) => fire(f.docListeners, type, { target: { id: 'muBtnInfo' }, clientX: 600, clientY: 10, ...ev });
    const key = (ev) => fire(f.winListeners, 'keydown', { ctrlKey: false, metaKey: false, altKey: false, repeat: false, target: {}, ...ev });
    // `ms` of a 60 Hz screen. Frame timestamps come from the page clock, as
    // performance.now() and requestAnimationFrame share one clock in browsers.
    const play = (ms) => {
        for (let n = Math.round(ms * 60 / 1000); n > 0; n--) {
            f.clock.tick(1000 / 60);
            f.refresh(f.clock.now());
        }
    };
    const count = (name, ...args) => calls.filter((c) => c[0] === name && args.every((a, i) => c[i + 1] === a)).length;
    const pump = () => workers.find((w) => w.url === 'blob:pump');
    return { ...f, calls, lbutton, text, lockText, canvasEl, game, onGame, onBar, key, fire, play, count, pump,
        clickAuto: () => clicks[0]({ preventDefault() {} }), clickLock: () => lockClicks[0]({ preventDefault() {} }) };
}

for (const [mode, gateway] of [['solo', null], ['gateway', { ws: '/ws' }]]) {
    test(`${mode} mode: Auto holds the right button and leaves the cursor where the mouse is`, () => {
        const a = loadAuto({ gateway });
        a.loop();
        a.onGame('mousemove', { clientX: 200, clientY: 140 }); // (100, 50) in the 640x480 layout
        a.clickAuto();
        assert.equal(a.sandbox.muAutoAttackActive, true);
        assert.deepEqual(a.calls, [['_mu_auto_attack', 0]], 'the client mode pins the cursor and drops real right clicks');
        assert.equal(a.text.textContent, 'Stop');
        assert.ok(a.pump(), 'the background frame timer started');

        a.calls.length = 0;
        a.play(500);
        // _mu_rbutton(1) centres the cursor until _mu_cursor was called once:
        // the first press hands over the mouse position, then nothing moves it.
        assert.deepEqual(a.calls.slice(0, 2), [['_mu_cursor', 100, 50], ['_mu_rbutton', 1]]);
        assert.equal(a.count('_mu_cursor'), 1, 'the skill goes where the mouse points (Elf arrows keep their direction)');
        const presses = a.count('_mu_rbutton', 1);
        assert.ok(presses >= 4 && presses <= 5, `pressed again every 120 ms (${presses} in 500 ms)`);
        assert.equal(a.count('_mu_rbutton', 0), 0);

        a.clickAuto();
        assert.equal(a.sandbox.muAutoAttackActive, false);
        assert.equal(a.count('_mu_rbutton', 0), 1, 'stopping releases the button');
        assert.equal(a.text.textContent, 'Auto');
        a.calls.length = 0;
        a.play(500);
        assert.deepEqual(a.calls, [], 'off: nothing before the frames');
    });
}

test('Auto: moving the mouse changes nothing; a left click on the game is a normal click', () => {
    const a = loadAuto();
    a.loop();
    a.clickAuto();
    a.play(100);

    a.calls.length = 0;
    assert.equal(a.onGame('mousemove', { clientX: 1279, clientY: 999 }).stopped, false, 'the game gets the mouse');
    a.onGame('wheel');
    a.play(500);
    assert.equal(a.count('_mu_rbutton', 0), 0, 'no pause while the mouse moves');
    assert.ok(a.count('_mu_rbutton', 1) >= 4);
    assert.deepEqual(a.calls.filter((c) => c[0] === '_mu_cursor'), [['_mu_cursor', 639, 479]],
        'the new mouse position, once, before the next press; never the middle');
    assert.equal(a.text.textContent, 'Stop');

    // Left button down on the game: the right one is let go until it comes up.
    a.calls.length = 0;
    a.onGame('mousedown', { button: 0, buttons: 1 });
    a.play(400);
    assert.deepEqual(a.calls, [['_mu_rbutton', 0]], 'released once, not pressed while the left button is down');
    a.calls.length = 0;
    a.fire(a.winListeners, 'mouseup', { button: 0, buttons: 0 });
    a.play(20);
    assert.deepEqual(a.calls, [['_mu_rbutton', 1]], 'pressed again on the next frame');

    // A real right click, or a left press off the game, does not let it go.
    a.calls.length = 0;
    a.onGame('mousedown', { button: 2, buttons: 2 });
    a.fire(a.docListeners, 'mousedown', { target: { id: 'muBtnInfo' }, button: 0, buttons: 1 });
    a.play(300);
    assert.equal(a.count('_mu_rbutton', 0), 0);
    assert.ok(a.count('_mu_rbutton', 1) >= 2);
    a.fire(a.winListeners, 'mouseup', { button: 0, buttons: 0 });

    // The page losing the focus mid-click (no mouseup) does not leave it let go.
    a.onGame('mousedown', { button: 0, buttons: 1 });
    a.play(100);
    a.calls.length = 0;
    a.fire(a.winListeners, 'blur', {});
    a.play(20);
    assert.deepEqual(a.calls, [['_mu_rbutton', 1]]);
});

test('F9 toggles Auto in the world, once per press; outside it the key is the client\'s', () => {
    const a = loadAuto();
    a.loop();
    a.game.set('sceneFlag', 2); // character select
    assert.equal(a.key({ key: 'F9', code: 'F9', keyCode: 120 }).stopped, false);
    assert.equal(a.sandbox.muAutoAttackActive, false);
    a.game.set('sceneFlag', 5);
    const f9 = a.key({ key: 'F9', code: 'F9', keyCode: 120 });
    assert.equal(f9.immediate, true, 'F9 never reaches the client');
    assert.equal(f9.prevented, true);
    assert.equal(a.sandbox.muAutoAttackActive, true);
    assert.equal(a.key({ key: 'F9', code: 'F9', keyCode: 120, repeat: true }).stopped, true, 'a held key repeats: swallowed');
    assert.equal(a.sandbox.muAutoAttackActive, true, 'the repeat does not toggle');
    assert.equal(a.sandbox.muMouseLocked, false, 'F9 does not lock the mouse');
    assert.equal(a.onGame('mousedown', { button: 0 }).stopped, false);
    assert.equal(a.key({ key: 'F9', code: 'F9', keyCode: 120, ctrlKey: true }).stopped, false, 'Ctrl+F9 is not Auto');
    // Left the world while on (logout): F9 still stops it.
    a.game.set('sceneFlag', 2);
    a.key({ key: 'F9', code: 'F9', keyCode: 120 });
    assert.equal(a.sandbox.muAutoAttackActive, false);
    // F10/F11 stay the client's 3D camera.
    a.game.set('sceneFlag', 5);
    assert.equal(a.key({ key: 'F10', code: 'F10', keyCode: 121 }).stopped, false);
    assert.equal(a.key({ key: 'F11', code: 'F11', keyCode: 122 }).stopped, false);
});

test('F8 locks the mouse: the cursor stays on the spot and the game gets no mouse; the top bar and keys still work', () => {
    const a = loadAuto();
    a.loop();
    a.onGame('mousemove', { clientX: 400, clientY: 340 }); // (200, 150)
    a.onGame('mousedown', { button: 0, buttons: 1 }); // walking
    const f8 = a.key({ key: 'F8', code: 'F8', keyCode: 119 });
    assert.equal(f8.immediate, true, 'F8 never reaches the client');
    assert.equal(a.sandbox.muMouseLocked, true);
    assert.deepEqual(a.lbutton, [0], 'a left button held to walk is let go: its release will not reach the game');
    assert.deepEqual(a.calls, [['_mu_cursor', 200, 150]], 'the game cursor is put on the spot');
    assert.equal(a.lockText.textContent, 'Unlock');
    assert.equal(a.canvasEl.style.cursor, 'default', 'the real pointer shows over the game');

    for (const type of ['mousemove', 'mousedown', 'mouseup', 'click', 'dblclick', 'wheel', 'contextmenu', 'auxclick']) {
        const e = a.onGame(type, { clientX: 1279, clientY: 999, button: type === 'mousedown' ? 0 : 2 });
        assert.equal(e.stopped, true, `${type} on the game never reaches the client`);
    }
    assert.equal(a.onGame('mousedown', { button: 0 }).prevented, true, 'no focus or text selection either');
    assert.equal(a.onBar('mousedown', { button: 0 }).stopped, false, 'the top bar is not the game');
    assert.equal(a.onBar('click', { button: 0 }).stopped, false);
    assert.equal(a.key({ key: '2', code: 'Digit2', keyCode: 50 }).stopped, false, 'skills');
    assert.equal(a.key({ key: 'q', code: 'KeyQ', keyCode: 81 }).stopped, false, 'potions');

    // Auto with the mouse locked: every press on the spot, a left click never pauses it.
    a.calls.length = 0;
    a.key({ key: 'F9', code: 'F9', keyCode: 120 });
    a.onGame('mousedown', { button: 0, buttons: 1 });
    a.play(500);
    assert.equal(a.count('_mu_rbutton', 0), 0, 'never let go');
    const presses = a.count('_mu_rbutton', 1);
    assert.ok(presses >= 4, `${presses} presses`);
    assert.equal(a.count('_mu_cursor', 200, 150), presses, 'every press on the spot, whatever the mouse does');
    assert.equal(a.calls.filter((c) => c[0] === '_mu_cursor').length, presses);

    // Unlocked: the game gets the mouse again and Auto follows it.
    a.fire(a.winListeners, 'mouseup', { button: 0, buttons: 0 });
    a.key({ key: 'F8', code: 'F8', keyCode: 119 });
    assert.equal(a.sandbox.muMouseLocked, false);
    assert.equal(a.lockText.textContent, 'Lock');
    assert.equal(a.canvasEl.style.cursor, '');
    assert.equal(a.sandbox.muAutoAttackActive, true, 'Auto keeps going');
    assert.equal(a.onGame('mousemove', { clientX: 10, clientY: 50 }).stopped, false);
    a.calls.length = 0;
    a.play(200);
    assert.deepEqual(a.calls.filter((c) => c[0] === '_mu_cursor'), [['_mu_cursor', 5, 5]], 'the mouse again, once');
});

test('Lock button: it locks where the mouse last rested on the game; F8 off the game too', () => {
    const a = loadAuto();
    a.loop();
    a.onGame('mousemove', { clientX: 300, clientY: 240 }); // (150, 100): rests here
    a.play(1000);
    // On the way to the top bar the mouse crosses the game without stopping.
    a.onGame('mousemove', { clientX: 320, clientY: 120 });
    a.clock.tick(20);
    a.onGame('mousemove', { clientX: 340, clientY: 42 });
    a.clock.tick(20);
    a.onBar('mousemove');
    a.clickLock();
    assert.equal(a.sandbox.muMouseLocked, true);
    assert.deepEqual(a.calls, [['_mu_cursor', 150, 100]]);
    a.clickLock();
    a.calls.length = 0;
    a.key({ key: 'F8', code: 'F8', keyCode: 119 });
    assert.deepEqual(a.calls, [['_mu_cursor', 150, 100]], 'F8 with the mouse on the top bar');
    a.clickLock();

    // Never on the game: the middle. Outside the world F8 is left alone.
    const b = loadAuto();
    b.clickLock();
    assert.deepEqual(b.calls, [['_mu_cursor', 320, 240]]);
    b.clickLock();
    b.game.set('sceneFlag', 2);
    assert.equal(b.key({ key: 'F8', code: 'F8', keyCode: 119 }).stopped, false);
    assert.equal(b.sandbox.muMouseLocked, false);
});

test('Auto: the hold is renewed every 10 minutes (the client drops one that lasts an hour)', () => {
    const a = loadAuto();
    a.loop();
    a.clickAuto();
    a.calls.length = 0;
    a.play(10 * 60 * 1000 - 1000);
    assert.equal(a.count('_mu_rbutton', 0), 0, 'held for 10 minutes');
    let frames = 0;
    while (a.count('_mu_rbutton', 0) === 0 && frames < 120) { a.play(1000 / 60); frames++; }
    assert.ok(frames > 0 && frames < 120, `let go at 10 minutes (frame ${frames} of the last 2 s)`);
    a.calls.length = 0;
    a.play(130);
    assert.equal(a.count('_mu_rbutton', 1), 0, 'up for 150 ms, so logic steps see it up');
    a.play(50);
    assert.ok(a.count('_mu_rbutton', 1) >= 1, 'then held again');
    assert.equal(a.count('_mu_rbutton', 0), 0, 'once');
});

test('Auto off: the mouse on the game changes nothing', () => {
    const a = loadAuto();
    a.loop();
    assert.equal(a.onGame('mousemove').stopped, false);
    assert.equal(a.onGame('mousedown', { button: 0, buttons: 1 }).stopped, false);
    a.fire(a.winListeners, 'mouseup', { button: 0, buttons: 0 });
    a.play(500);
    assert.deepEqual(a.calls, []);
    assert.equal(a.pump(), undefined, 'no background timer');
});

test('Auto in a hidden tab: the worker timer runs the frames the browser no longer runs', () => {
    const a = loadAuto();
    const frames = a.loop();
    a.clickAuto();
    a.play(100);
    const pump = a.pump();
    assert.ok(pump && typeof pump.onmessage === 'function');

    // The browser still runs frames: the timer leaves them alone.
    const n = frames.length;
    pump.onmessage();
    assert.equal(frames.length, n);

    // No frame for 300 ms (hidden, minimised, covered): each tick runs one frame.
    a.clock.tick(300);
    a.calls.length = 0;
    pump.onmessage();
    assert.equal(frames.length, n + 1);
    assert.deepEqual(a.calls, [['_mu_rbutton', 1]], 'Auto acts on that frame');
    for (let i = 0; i < 10; i++) { a.clock.tick(50); pump.onmessage(); }
    assert.equal(frames.length, n + 11, 'one frame per 50 ms tick');
    assert.ok(a.count('_mu_rbutton', 1) >= 4, 'and keeps attacking');

    // Back on screen: the browser's frames again, each one once.
    a.play(100);
    const m = frames.length;
    pump.onmessage();
    assert.equal(frames.length, m, 'the timer is idle while the browser runs frames');
    assert.ok(m - (n + 11) >= 5 && m - (n + 11) <= 7, `browser frames after the stall: ${m - (n + 11)}`);

    // Auto off: the next tick ends the timer, and it runs no frame.
    a.clickAuto();
    a.clock.tick(500);
    pump.onmessage();
    assert.equal(pump.terminated, true);
    assert.equal(frames.length, m);
});

// ── Command window (D) ──

function loadCommands({ gateway = { ws: '/ws' } } = {}) {
    const a = loadAuto({ gateway });
    const sent = [];
    a.sandbox.soloBridge.send = (bytes) => sent.push(Uint8Array.from(bytes));
    const enters = [];
    a.sandbox.muEnterKey = (down) => enters.push(down);
    const D = (ev = {}) => a.key({ key: 'd', code: 'KeyD', keyCode: 68, ...ev });
    const esc = () => a.key({ key: 'Escape', code: 'Escape', keyCode: 27 });
    const win = () => a.elements.muCommandWindow;
    const tag = () => a.elements.muCommandTag;
    const button = (id) => win().children.find((c) => c.id === 'muCmd_' + id);
    const pick = (id) => button(id).listeners.click({ preventDefault() {} });
    const toast = () => a.elements.muToast && a.elements.muToast.textContent;
    a.elements.muToast = { textContent: '', classList: { add() {}, remove() {} } };
    return { ...a, sent, enters, D, esc, win, tag, button, pick, toast };
}

test('Command window: D opens and closes it in the world, never while a text box has the keys', () => {
    const c = loadCommands();
    const d = c.D();
    assert.equal(d.immediate, true, 'D never reaches the client');
    assert.equal(c.win().classList.contains('open'), true);
    assert.deepEqual(c.win().children.filter((x) => x.id).map((x) => x.textContent), ['Trade', 'Party', 'Whisper', 'Guild', 'Guild War']);
    c.D();
    assert.equal(c.win().classList.contains('open'), false, 'D again closes it');
    c.D();
    assert.equal(c.esc().immediate, true, 'Esc closes it, not the game menu');
    assert.equal(c.win().classList.contains('open'), false);
    assert.equal(c.esc().stopped, false, 'with nothing open, Esc is the game\'s');

    // The chat, the guild name, a Zen amount, a code: the d is typed.
    for (const [field, value] of [['inputEnable', 1], ['guildInput', 1], ['imeMode', 1], ['goldInput', 1], ['errorMessage', 126], ['errorMessage', 152]]) {
        const byte = ['guildInput', 'imeMode', 'goldInput'].includes(field);
        if (byte) c.game.heap[GAME[field]] = value; else c.game.set(field, value);
        assert.equal(c.D().stopped, false, `${field}=${value}: the d is typed`);
        assert.equal(c.win().classList.contains('open'), false);
        if (byte) c.game.heap[GAME[field]] = 0; else c.game.set(field, 0);
    }
    c.game.set('sceneFlag', 2);
    assert.equal(c.D().stopped, false, 'outside the world D is the client\'s');
    assert.equal(c.D({ ctrlKey: true }).stopped, false);
});

test('Command window: a picked command goes to the player right-clicked, never as an attack', () => {
    const c = loadCommands();
    c.game.put(7, { name: 'Buyer', index: 9001 });
    c.D();
    c.pick('trade');
    assert.equal(c.win().classList.contains('open'), false, 'picking closes the window');
    assert.equal(c.tag().classList.contains('open'), true, 'the command follows the mouse');
    c.onGame('mousemove', { clientX: 500, clientY: 300 });
    assert.equal(c.tag().style.left, '516px');

    // Nobody under the mouse: kept, and the click does not attack.
    let e = c.onGame('mousedown', { button: 2 });
    assert.equal(e.stopped, true);
    assert.deepEqual(c.sent, []);
    assert.match(c.toast(), /No player there/);
    assert.equal(c.onGame('mouseup', { button: 2 }).stopped, true, 'its release is swallowed too');

    // A monster under the mouse is no player either.
    c.game.put(8, { name: 'Spider', index: 3000, kind: 2, model: 0 });
    c.game.hover(8);
    c.onGame('mousedown', { button: 2 });
    assert.deepEqual(c.sent, []);
    // Nor is the hero.
    c.game.hover(0);
    c.onGame('mousedown', { button: 2 });
    assert.deepEqual(c.sent, []);

    c.game.hover(7);
    e = c.onGame('mousedown', { button: 2 });
    assert.equal(e.stopped, true);
    assert.equal(c.sent.length, 1);
    const plain = new Uint8Array(16);
    plain.set([0xC1, 16, 0xFB, 0, 9001 >> 8, 9001 & 255]);
    plain.set(Buffer.from('Buyer'), 6);
    assert.deepEqual(Array.from(c.sent[0]), Array.from(proto.frameC1(plain)), 'C1 FB, chain-XORed like the client');
    assert.match(c.toast(), /Trade: sent to Buyer/);
    assert.equal(c.tag().classList.contains('open'), false, 'used once');
    assert.equal(c.onGame('mousedown', { button: 2 }).stopped, false, 'the next right click attacks again');

    for (const [id, action] of [['party', 1], ['guild', 2], ['war', 3]]) {
        c.D();
        c.pick(id);
        c.onGame('mousedown', { button: 2 });
        assert.equal(c.sent[c.sent.length - 1][3] ^ c.sent[c.sent.length - 1][2] ^ 0x89, action, `${id} is action ${action}`);
    }

    // Esc and D drop a picked command.
    c.D();
    c.pick('party');
    c.esc();
    assert.equal(c.tag().classList.contains('open'), false);
    assert.equal(c.onGame('mousedown', { button: 2 }).stopped, false);
    c.D();
    c.pick('party');
    c.D();
    assert.equal(c.tag().classList.contains('open'), false, 'D drops it and opens the window');
    assert.equal(c.win().classList.contains('open'), true);
});

test('Command window: Whisper fills the whisper box and opens the chat', () => {
    const c = loadCommands();
    c.game.put(3, { name: 'Friend', index: 9002 });
    c.game.hover(3);
    // An old name in the whisper box, and its field had the keys.
    for (let k = 0; k < 10; k++) c.game.heap[GAME.inputText + 256 + k] = 0x41;
    c.game.set('inputIndex', 1);
    c.game.set('whisperOn', 0);
    c.D();
    c.pick('whisper');
    c.onGame('mousedown', { button: 2 });
    assert.equal(c.game.text(GAME.inputText + 256, 11), 'Friend');
    assert.equal(c.game.dv.getInt32(GAME.inputLength + 4, true), 6);
    assert.equal(c.game.get('whisperOn'), 1, 'the whisper bar is shown (F3)');
    assert.equal(c.game.get('inputIndex'), 0, 'the message box gets the keys');
    assert.deepEqual(c.enters, [true, false], 'Enter opens the chat');
    assert.deepEqual(c.sent, [], 'nothing goes to the server');

    // The chat already open: no Enter (it would send or close it). D is
    // typed then, so the window was opened before the chat.
    c.D();
    c.pick('whisper');
    c.game.set('inputEnable', 1);
    c.onGame('mousedown', { button: 2 });
    assert.equal(c.game.text(GAME.inputText + 256, 11), 'Friend');
    assert.deepEqual(c.enters, [true, false]);
});

test('Command window: a command cannot be picked while the mouse is locked; Auto alone is fine', () => {
    const c = loadCommands();
    c.loop();
    c.key({ key: 'F8', code: 'F8', keyCode: 119 });
    c.D();
    c.pick('trade');
    assert.ok(!c.tag() || !c.tag().classList.contains('open'));
    assert.match(c.toast(), /Unlock the mouse \(F8\)/);
    c.key({ key: 'F8', code: 'F8', keyCode: 119 });
    c.key({ key: 'F9', code: 'F9', keyCode: 120 });
    c.D();
    c.pick('trade');
    assert.equal(c.tag().classList.contains('open'), true);
});

test('the client wasm still reads the globals the page reads (web/shell_login.wasm)', () => {
    const wasm = fs.readFileSync(path.resolve(__dirname, '..', '..', 'web', 'shell_login.wasm'));
    const uleb = (v) => { const out = []; do { let b = v & 0x7F; v >>>= 7; if (v) b |= 0x80; out.push(b); } while (v); return out; };
    const sleb = (v) => { const out = []; for (;;) { const b = v & 0x7F; v >>= 7; if ((v === 0 && !(b & 0x40)) || (v === -1 && (b & 0x40))) { out.push(b); return out; } out.push(b | 0x80); } };
    const has = (bytes) => wasm.indexOf(Buffer.from(bytes)) >= 0;
    for (const [field, addr] of Object.entries(GAME)) {
        // i32.const 0; i32.load/load8/store <addr>, or i32.const <addr> (an array base).
        const found = [[0x28, 2], [0x2C, 0], [0x2D, 0], [0x36, 2], [0x3A, 0]].some(([op, align]) => has([0x41, 0, op, align, ...uleb(addr)])) ||
            has([0x41, ...sleb(addr)]);
        assert.ok(found, `${field} (${addr}) is no longer read by the client: find its new address`);
    }
    // And the page uses the same numbers.
    const ADDR = /var A = \{([\s\S]*?)\};/.exec(APP_JS)[1];
    for (const [field, addr] of Object.entries(GAME)) assert.match(ADDR, new RegExp(`${field}: ${addr},?`), field);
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

// ── Clipboard paste ─────────────────────────────────────────────────────────
function loadPaste(gateway = null) {
    const app = loadApp({ gateway });
    const keys = [];
    app.sandbox.Module._mu_key = (...a) => keys.push(a);
    const keydown = (ev) => {
        const e = { ctrlKey: false, metaKey: false, altKey: false, key: '', code: '', stopped: false,
            stopImmediatePropagation() { this.stopped = true; }, ...ev };
        (app.winListeners.keydown || []).filter((l) => l.capture).forEach((l) => l.fn(e));
        return e;
    };
    const paste = (text, target = { closest: () => null }) => {
        const e = { target, prevented: false, clipboardData: { getData: (t) => (t === 'text/plain' ? text : '') },
            preventDefault() { this.prevented = true; } };
        (app.docListeners.paste || []).forEach((l) => l.fn(e));
        return e;
    };
    return { ...app, keys, keydown, paste };
}

test('paste: Ctrl+V and Cmd+V never reach the client keydown handler; other keys do', () => {
    const { keydown } = loadPaste();
    assert.equal(keydown({ ctrlKey: true, key: 'v', code: 'KeyV' }).stopped, true);
    assert.equal(keydown({ metaKey: true, key: 'v', code: 'KeyV' }).stopped, true);
    assert.equal(keydown({ ctrlKey: true, key: 'V', shiftKey: true, code: 'KeyV' }).stopped, true);
    assert.equal(keydown({ ctrlKey: true, key: 'м', code: 'KeyV' }).stopped, true, 'non-Latin layout');
    assert.equal(keydown({ key: 'v', code: 'KeyV' }).stopped, false, 'plain v is typed');
    assert.equal(keydown({ ctrlKey: true, altKey: true, key: 'v', code: 'KeyV' }).stopped, false, 'AltGr');
    assert.equal(keydown({ ctrlKey: true, key: 'c', code: 'KeyC' }).stopped, false);
    assert.equal(keydown({ ctrlKey: true, key: 'v', code: 'KeyB' }).stopped, true, 'Dvorak: key wins');
    assert.equal(keydown({ ctrlKey: true, key: 'b', code: 'KeyV' }).stopped, false, 'Dvorak: Ctrl+B left alone');
});

test('paste: text goes through _mu_key as WM_CHARs, sanitized', () => {
    const { keys, paste } = loadPaste();
    const e = paste('  /make 1 2\r\nñá€\tok\u0007 ');
    assert.equal(e.prevented, true);
    assert.deepEqual(keys.map(([d, vk]) => [d, vk]).every(([d, vk]) => d === 1 && vk === -1), true);
    assert.equal(String.fromCharCode(...keys.map((k) => k[2])), '/make 1 2 ñá ok');
});

test('paste: decomposed accents are composed; length is capped at 255', () => {
    const { keys, paste } = loadPaste();
    paste('n\u0303');
    assert.deepEqual(keys.map((k) => k[2]), [0xF1]);
    keys.length = 0;
    paste('x'.repeat(1000));
    assert.equal(keys.length, 255);
});

test('paste: empty clipboard, HTML inputs and a missing module are left alone; gateway mode pastes too', () => {
    const { sandbox, keys, paste } = loadPaste();
    assert.equal(paste('').prevented, false);
    assert.equal(paste('abc', { closest: () => ({}) }).prevented, false);
    assert.equal(keys.length, 0);
    delete sandbox.Module._mu_key;
    assert.equal(sandbox.muPasteText('abc'), 0);

    const gw = loadPaste({ ws: '/ws' });
    assert.equal(gw.paste('hi').prevented, true);
    assert.equal(String.fromCharCode(...gw.keys.map((k) => k[2])), 'hi');
});

// ── Browser shortcuts ───────────────────────────────────────────────────────
test('shortcuts: Cmd combinations and hard reload reach the browser; game keys do not', () => {
    const { keydown } = loadPaste();
    assert.equal(keydown({ metaKey: true, shiftKey: true, key: 'R', code: 'KeyR' }).stopped, true, 'Cmd+Shift+R');
    assert.equal(keydown({ metaKey: true, key: 'r', code: 'KeyR' }).stopped, true, 'Cmd+R');
    assert.equal(keydown({ metaKey: true, key: 'w', code: 'KeyW' }).stopped, true, 'Cmd+W');
    assert.equal(keydown({ ctrlKey: true, shiftKey: true, key: 'R', code: 'KeyR' }).stopped, true, 'Ctrl+Shift+R');
    assert.equal(keydown({ ctrlKey: true, key: 'F5', code: 'F5' }).stopped, true, 'Ctrl+F5');
    assert.equal(keydown({ key: 'r', code: 'KeyR' }).stopped, false, 'plain r is typed');
    assert.equal(keydown({ ctrlKey: true, key: 'r', code: 'KeyR' }).stopped, false, 'Ctrl+R left to the game');
    assert.equal(keydown({ key: 'F5', code: 'F5' }).stopped, false, 'F5 left to the game');
    assert.equal(keydown({ ctrlKey: true, key: '1', code: 'Digit1' }).stopped, false, 'Ctrl+1 left to the game');
});

// ── Frame cap ───────────────────────────────────────────────────────────────
function loadFrames({ search = '', saved = null, globals = {}, gateway, elements } = {}) {
    const queue = [];
    let rawId = 0;
    const cancelled = new Set();
    const store = { data: saved === null ? {} : { muMaxFps: saved } };
    const localStorage = {
        getItem: (k) => (k in store.data ? store.data[k] : null),
        setItem: (k, v) => { store.data[k] = String(v); },
    };
    const app = loadApp({
        gateway,
        elements,
        globals: {
            requestAnimationFrame: (cb) => { queue.push({ id: ++rawId, cb }); return rawId; },
            cancelAnimationFrame: (id) => cancelled.add(id),
            localStorage,
            location: { protocol: 'https:', host: 'mu.example.org', hostname: 'mu.example.org', search },
            ...globals,
        },
    });
    // One screen refresh at time t: run what was queued before it.
    const refresh = (t) => {
        const now = queue.splice(0);
        now.forEach((f) => { if (!cancelled.has(f.id)) f.cb(t); });
    };
    // A loop that asks for the next frame from each frame, like the main loop.
    const loop = () => {
        const frames = [];
        const tick = (t) => { frames.push(t); app.sandbox.requestAnimationFrame(tick); };
        app.sandbox.requestAnimationFrame(tick);
        return frames;
    };
    return { ...app, refresh, loop, store };
}

function runScreen(f, hz, ms) {
    for (let t = 1000; t < 1000 + ms; t += 1000 / hz) f.refresh(t);
}

test('frame cap: a 120 Hz or 144 Hz screen gets 60 frames a second, a 60 Hz one keeps every frame', () => {
    for (const [hz, want] of [[60, 60], [120, 60], [144, 60], [75, 60], [50, 50]]) {
        const f = loadFrames();
        const frames = f.loop();
        runScreen(f, hz, 1000);
        assert.ok(Math.abs(frames.length - want) <= 1, `${hz} Hz: ${frames.length} frames`);
    }
    // 60 Hz with timestamps up to 1.5 ms off (Firefox): still every frame.
    const f = loadFrames();
    const frames = f.loop();
    for (let i = 0; i < 60; i++) f.refresh(1000 + i * (1000 / 60) + ((i * 7) % 4 - 1.5));
    assert.equal(frames.length, 60);
});

test('frame cap: every callback of one refresh gets the same answer', () => {
    const f = loadFrames();
    const a = f.loop();
    const b = f.loop();
    runScreen(f, 120, 500);
    assert.deepEqual(a, b);
});

test('frame cap: ?fps=N is remembered, ?fps=0 removes the cap, out of range is clamped', () => {
    const f30 = loadFrames({ search: '?fps=30' });
    assert.equal(f30.store.data.muMaxFps, '30');
    const frames = f30.loop();
    runScreen(f30, 120, 1000);
    assert.ok(Math.abs(frames.length - 30) <= 1, `${frames.length} frames`);

    const off = loadFrames({ saved: '30', search: '?fps=0' });
    assert.equal(off.sandbox.muFrameCap, undefined);
    const all = off.loop();
    runScreen(off, 120, 1000);
    assert.ok(all.length >= 119, `${all.length} frames`);

    assert.equal(loadFrames({ saved: '5' }).sandbox.muFrameCap, 20);
    assert.equal(loadFrames({ saved: '999' }).sandbox.muFrameCap, 240);
    assert.equal(loadFrames({ saved: 'junk' }).sandbox.muFrameCap, 60);
});

test('frame cap: cancelAnimationFrame stops a waiting callback; a stall restarts the pace', () => {
    const f = loadFrames();
    let ran = 0;
    const id = f.sandbox.requestAnimationFrame(() => { ran++; });
    f.sandbox.cancelAnimationFrame(id);
    f.refresh(1000);
    assert.equal(ran, 0);

    const frames = f.loop();
    runScreen(f, 120, 100);
    const before = frames.length;
    f.refresh(60000); // tab came back after a minute
    assert.equal(frames.length, before + 1, 'first frame after the stall is drawn');
});

// ── Enter delivery ──────────────────────────────────────────────────────────
function loadEnter(opts) {
    const f = loadFrames(opts);
    const keys = [];
    f.sandbox.Module._mu_key = (...a) => keys.push(a);
    const fire = (type, ev) => {
        const e = { key: 'Enter', code: 'Enter', keyCode: 13, ctrlKey: false, metaKey: false, altKey: false, repeat: false,
            target: { closest: () => null }, stopped: false, prevented: false,
            stopImmediatePropagation() { this.stopped = true; }, preventDefault() { this.prevented = true; }, ...ev };
        for (const l of (f.winListeners[type] || []).filter((x) => x.capture)) {
            l.fn(e);
            if (e.stopped) break;
        }
        return e;
    };
    // The game loop: records, for each drawn frame, its time and the gap since
    // the previous one (what the client's frame limiter adds to the logic budget).
    const drawn = [];
    const tick = (t) => { drawn.push({ t, keysBefore: keys.length }); f.sandbox.requestAnimationFrame(tick); };
    f.sandbox.requestAnimationFrame(tick);
    return { ...f, keys, fire, drawn };
}

test('enter: held back until a frame follows a gap over 40 ms, then handed over and released', () => {
    const f = loadEnter();
    let t = 1000;
    const step = (n) => { for (let i = 0; i < n; i++) { t += 1000 / 60; f.refresh(t); } };
    step(10);
    const e = f.fire('keydown', {});
    assert.equal(e.stopped, true, 'the client never sees the raw Enter');
    assert.equal(e.prevented, true);
    assert.equal(f.keys.length, 0);
    f.fire('keyup', {});
    step(10);
    assert.deepEqual(f.keys, [[1, 13, 13], [0, 13, 0]]);
    // The Enter goes in right before the frame after one drawn after a long gap.
    const idx = f.drawn.findIndex((d, i) => i + 1 < f.drawn.length && f.drawn[i + 1].keysBefore === 1);
    assert.ok(idx > 0, 'Enter handed over between two frames');
    const gap = f.drawn[idx].t - f.drawn[idx - 1].t;
    assert.ok(gap >= 52, `long frame gap ${gap}`);
});

test('enter: still held when released late; repeats ignored; two presses give two Enters', () => {
    const f = loadEnter();
    let t = 1000;
    const step = (n) => { for (let i = 0; i < n; i++) { t += 1000 / 120; f.refresh(t); } };
    step(4);
    f.fire('keydown', {});
    f.fire('keydown', { repeat: true });
    step(20);
    assert.deepEqual(f.keys, [[1, 13, 13]], 'latched while the key is down');
    f.fire('keyup', {});
    assert.deepEqual(f.keys, [[1, 13, 13]], 'the client clears its own latch on keyup');

    f.keys.length = 0;
    f.fire('keydown', {}); f.fire('keyup', {});
    f.fire('keydown', {}); f.fire('keyup', {});
    step(40);
    assert.deepEqual(f.keys, [[1, 13, 13], [0, 13, 0], [1, 13, 13], [0, 13, 0]]);
});

test('enter: modifiers, HTML controls and a missing module are left to the page', () => {
    const f = loadEnter();
    assert.equal(f.fire('keydown', { metaKey: true }).stopped, true, 'Cmd+Enter goes to the browser (section 8)');
    assert.equal(f.keys.length, 0);
    assert.equal(f.fire('keydown', { altKey: true }).stopped, false);
    assert.equal(f.fire('keydown', { target: { closest: () => ({}) } }).stopped, false);
    delete f.sandbox.Module._mu_key;
    assert.equal(f.fire('keydown', {}).stopped, false);
    assert.equal(f.fire('keydown', { key: 'a', code: 'KeyA', keyCode: 65 }).stopped, false);
});

test('enter: works with the cap off, and through muEnterKey for the touch keyboard', () => {
    const f = loadEnter({ search: '?fps=0' });
    let t = 1000;
    f.sandbox.muEnterKey(true);
    for (let i = 0; i < 20; i++) { t += 1000 / 120; f.refresh(t); }
    assert.deepEqual(f.keys, [[1, 13, 13]]);
    f.sandbox.muEnterKey(false);
    assert.deepEqual(f.keys, [[1, 13, 13], [0, 13, 0]]);
});

// ── Performance panel ───────────────────────────────────────────────────────
test('stats panel: off by default; ?stats=1 shows fps, screen rate, frame time, canvas and ping', async () => {
    const timers = [];
    const fakeInterval = (fn) => { timers.push(fn); return timers.length; };
    assert.equal(loadFrames({ globals: { setInterval: fakeInterval } }).elements.muStats, undefined);
    assert.equal(timers.length, 0, 'no timers when off');

    let nowMs = 0;
    const f = loadFrames({
        search: '?stats=1',
        globals: {
            setInterval: fakeInterval,
            performance: { now: () => nowMs },
            devicePixelRatio: 2,
        },
    });
    assert.equal(f.store.data.muStats, '1', 'remembered');
    f.elements.canvas = { width: 2560, height: 1400 };
    const frames = f.loop();
    // One second of a 120 Hz screen, capped at 60.
    for (let i = 0; i < 120; i++) { nowMs = i * (1000 / 120); f.refresh(1000 + nowMs); }
    nowMs = 1000;
    await Promise.resolve();
    timers[0]();
    const text = f.elements.muStats.textContent;
    assert.ok(frames.length >= 59 && frames.length <= 61);
    assert.match(text, /^fps 6\d \(screen 12\d Hz, cap 60\)/);
    assert.match(text, /canvas 2560x1400 @2\.00x/);
    assert.match(text, /ping (\d+ ms|-)/);
});

test('stats panel: the Stats button turns it on and off, remembered, and shows its state', () => {
    let next = 0;
    const live = new Set();
    const globals = {
        setInterval: () => { live.add(++next); return next; },
        clearInterval: (id) => { live.delete(id); },
    };
    const classes = new Set();
    let click = null;
    const btn = {
        attributes: {},
        title: '',
        classList: { toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); } },
        setAttribute(k, v) { this.attributes[k] = v; },
        addEventListener: (type, fn) => { if (type === 'click') click = fn; },
    };
    const f = loadFrames({ elements: { muBtnStats: btn }, globals });
    assert.equal(live.size, 0, 'off by default');
    assert.equal(classes.has('active'), false);
    assert.equal(btn.attributes['aria-pressed'], 'false');

    click({ preventDefault() {} });
    assert.equal(f.store.data.muStats, '1', 'remembered on');
    assert.equal(live.size, 2, 'render and ping timers');
    assert.ok(classes.has('active'));
    assert.equal(btn.attributes['aria-pressed'], 'true');
    assert.match(btn.title, /Hide/);

    click({ preventDefault() {} });
    assert.equal(f.store.data.muStats, '0', 'remembered off');
    assert.equal(live.size, 0, 'timers stopped');
    assert.equal(classes.has('active'), false);

    // A page loaded with it on shows the button pressed.
    classes.clear();
    const g = loadFrames({ elements: { muBtnStats: btn }, globals, saved: null, search: '?stats=1' });
    assert.ok(classes.has('active'));
    assert.equal(g.store.data.muStats, '1');
});
