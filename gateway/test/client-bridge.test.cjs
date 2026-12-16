'use strict';
// Runs web/app.js in a VM with a stub DOM to check both bridges:
// - gateway mode (window.MU_GATEWAY set): WebSocket transport, no server worker;
// - solo mode (no MU_GATEWAY): the Web Worker bridge, as before.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS = fs.readFileSync(path.resolve(__dirname, '..', '..', 'web', 'app.js'), 'utf8');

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

function loadApp({ gateway, sessionStatus = 200 }) {
    FakeWebSocket.instances = [];
    const workers = [];
    const fetches = [];
    const sandbox = {
        console: { log() {}, warn() {}, error() {} },
        setTimeout, clearTimeout, setInterval, clearInterval, URLSearchParams, Uint8Array, Promise,
        location: { protocol: 'https:', host: 'mu.example.org', hostname: 'mu.example.org', search: '', replace(u) { sandbox.redirectedTo = u; }, reload() { sandbox.reloaded = true; } },
        document: {
            readyState: 'complete',
            getElementById: () => null,
            querySelectorAll: () => [],
            addEventListener() {},
            hasFocus: () => true,
        },
        navigator: {},
        localStorage: { getItem: () => null, setItem() {} },
        WebSocket: FakeWebSocket,
        Worker: class { constructor(url) { this.url = url; this.posted = []; workers.push(this); } postMessage(m) { this.posted.push(m); } },
        fetch: (url) => { fetches.push(url); return Promise.resolve({ status: sessionStatus, ok: sessionStatus === 200 }); },
        addEventListener() {},
    };
    sandbox.window = sandbox;
    sandbox.window.location = sandbox.location;
    if (gateway) sandbox.MU_GATEWAY = gateway;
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
    return { sandbox, workers, fetches, pushes };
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

test('solo mode: the Web Worker bridge is unchanged', async () => {
    const { sandbox, workers } = loadApp({ gateway: null });
    assert.equal(FakeWebSocket.instances.length, 0);
    assert.equal(workers.length, 1);
    assert.match(workers[0].url, /^server_worker\.js\?v=login117$/);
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
