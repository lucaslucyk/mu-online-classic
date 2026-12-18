'use strict';
// Owns the GameServer wasm module (gateway/dist/muserver-node.*): NODEFS
// mounts, callbacks, the index <-> connection map and the tick loop.
// See gateway/SERVER.md for the module contract.
//
// Rules from the contract:
// - Every module call runs on this thread and never from inside a callback;
//   callbacks only queue work, which runs after the module call returns.
// - Any exception out of the module means it is dead: report it and exit.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { ipKey } = require('./auth.cjs');

const TICK_INTERVAL_MS = 50;
const TICK_STEP_MS = 50;      // largest elapsedMs per SoloServer_Tick call
const MAX_CATCH_UP_MS = 1000; // game time dropped beyond this after a stall
const LOG_LINES_PER_SEC = 100;
const LOG_LINE_MAX = 400;
const HEALTHY_TICK_AGE_MS = 5000; // healthy() is false when the tick loop did not run for this long

// Rate-limited, de-duplicated sink for module output: LogAdd prints every
// line twice and a hostile client can make the server log a lot.
function makeModuleLog(write) {
    let last = '';
    let budget = LOG_LINES_PER_SEC;
    let suppressed = 0;
    const timer = setInterval(() => {
        if (suppressed) write(`[muserver] ${suppressed} log lines suppressed`);
        suppressed = 0;
        budget = LOG_LINES_PER_SEC;
    }, 1000);
    timer.unref();
    return (text) => {
        const line = String(text).replace(/\r/g, '').trimEnd();
        if (!line || line === last) return;
        last = line;
        if (budget <= 0) {
            suppressed++;
            return;
        }
        budget--;
        write(`[muserver] ${line.length > LOG_LINE_MAX ? line.slice(0, LOG_LINE_MAX) + '...' : line}`);
    };
}

// ConnectPlayer keeps at most 15 characters of the address, and the server only
// uses it for logs and the IP blacklist. IPv4 fits as is; an IPv6 address would
// be cut mid-way, so it becomes a stable 15-character token for its /64 (the
// same unit the gateway rate-limits): 'v6:' + 12 hex digits of sha1(/64).
function serverIp(ip) {
    const key = ipKey(ip);
    if (key.endsWith('::/64')) return 'v6:' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
    return key.slice(0, 15);
}

class Game {
    // opts: { distDir, dataDir, saveDir, logDir, difficulty, expRate, log, onFatal }
    constructor(opts) {
        this.opts = opts;
        this.log = opts.log || console.log;
        this.onFatal = opts.onFatal || ((e) => { throw e; });
        this.M = null;
        this.dead = false;
        this.inCall = false;
        this.byIndex = new Map(); // player index -> connection
        this.connecting = null;   // connection being created by ConnectPlayer
        this.dirty = new Set();   // connections with queued outgoing frames
        this.deferred = [];       // work queued by callbacks
        this.tickTimer = null;
        this.lastTickAt = 0;      // performance.now() of the last tick loop run (or of startTicking)
    }

    async start() {
        const { distDir, dataDir, saveDir, logDir, difficulty, expRate = 0 } = this.opts;
        const jsFile = path.join(distDir, 'muserver-node.js');
        if (!fs.existsSync(jsFile) || !fs.existsSync(path.join(distDir, 'muserver-node.wasm'))) {
            throw new Error(`${jsFile} or its .wasm is missing: run gateway/build-server.sh`);
        }
        const moduleLog = makeModuleLog(this.log);
        const create = require(jsFile);
        const M = await create({
            locateFile: (f) => path.join(distDir, f),
            print: moduleLog,
            printErr: moduleLog,
        });
        this.M = M;

        // /Data must be exactly '/Data': GameServer opens ".\\Data\\..." relative to '/'.
        for (const [mountPoint, root] of [['/Data', dataDir], ['/saves', saveDir], ['/logs', logDir]]) {
            M.FS.mkdir(mountPoint);
            M.FS.mount(M.NODEFS, { root }, mountPoint);
        }

        M._SoloServer_SetSendCallbackEx(M.addFunction((index, ptr, size) => {
            // The view points into wasm memory: copy it now.
            const bytes = Buffer.from(M.HEAPU8.subarray(ptr, ptr + size));
            let conn = this.byIndex.get(index);
            if (!conn && this.connecting && this.connecting.index === -1) {
                // The F1 00 greeting arrives before ConnectPlayer returns the index.
                conn = this.connecting;
                conn.index = index;
                this.byIndex.set(index, conn);
            }
            if (!conn) return;
            conn.out.push(bytes);
            this.dirty.add(conn);
        }, 'viii'));

        M._SoloServer_SetDisconnectCallback(M.addFunction((index) => {
            const conn = this.byIndex.get(index);
            this.byIndex.delete(index);
            if (!conn) return;
            conn.index = -1; // the index may be reused by the next ConnectPlayer
            this.deferred.push(() => conn.onServerDisconnect());
        }, 'vi'));

        this._call(() => M._SoloServer_SetDifficulty(difficulty));
        if (expRate > 0) this._call(() => M._SoloServer_SetExpRate(expRate));
        const ok = this._call(() => M.ccall('SoloServer_Init', 'number', ['string', 'string'], ['/Data', '/saves']));
        if (ok !== 1) throw new Error('SoloServer_Init failed');
        this.log(`[game] GameServer ready: difficulty ${M._SoloServer_GetDifficulty()}, experience ${M._SoloServer_GetExpRate()}x, ${M._SoloServer_GetMonsterCount()} monsters`);
    }

    // Runs one module call, then delivers what its callbacks queued.
    _call(fn) {
        if (this.dead) throw new Error('GameServer module is dead');
        if (this.inCall) throw new Error('re-entrant GameServer call');
        this.inCall = true;
        let result;
        try {
            result = fn();
        } catch (e) {
            this.dead = true;
            this.inCall = false;
            this.onFatal(e);
            throw e;
        }
        this.inCall = false;
        this._deliver();
        return result;
    }

    _deliver() {
        // Frames first, so a final message reaches the client before its socket closes.
        const dirty = [...this.dirty];
        this.dirty.clear();
        for (const conn of dirty) {
            const out = conn.out;
            conn.out = [];
            if (out.length) conn.write(out.length === 1 ? out[0] : Buffer.concat(out));
        }
        const work = this.deferred;
        this.deferred = [];
        for (const w of work) w();
    }

    // Creates a session for `conn` ({ index, out, write(buf), onServerDisconnect() })
    // bound to `account`. Returns the player index or -1 (server full / refused).
    connect(conn, ip, account) {
        conn.index = -1;
        conn.out = [];
        this.connecting = conn;
        let index;
        try {
            index = this._call(() => this.M.ccall('SoloServer_ConnectPlayer', 'number', ['string'], [serverIp(ip)]));
        } finally {
            this.connecting = null;
        }
        if (index < 0) {
            conn.index = -1;
            return -1;
        }
        if (conn.index !== index) {
            // No greeting was routed (should not happen): map it now.
            if (conn.index >= 0) this.byIndex.delete(conn.index);
            conn.index = index;
            this.byIndex.set(index, conn);
        }
        const bound = this._call(() => this.M.ccall('SoloServer_SetSessionAccount', 'number', ['number', 'string'], [index, account]));
        if (bound !== 1) {
            this.log(`[game] SetSessionAccount refused for index ${index}`);
            this.disconnect(conn);
            return -1;
        }
        return index;
    }

    // Passes one client frame. Returns false when the server rejected it.
    receive(conn, frame) {
        if (conn.index < 0) return false;
        const M = this.M;
        return this._call(() => {
            const ptr = M._malloc(frame.length);
            try {
                M.HEAPU8.set(frame, ptr);
                return M._SoloServer_ReceiveClientPacketFor(conn.index, ptr, frame.length) === 1;
            } finally {
                M._free(ptr);
            }
        });
    }

    // Host-side disconnect: saves the character and fires the disconnect
    // callback synchronously. Safe to call more than once.
    disconnect(conn) {
        if (conn.index < 0) return;
        const index = conn.index;
        this._call(() => this.M._SoloServer_DisconnectPlayer(index));
        if (conn.index === index) {
            // The callback did not fire (session already gone): drop the mapping.
            this.byIndex.delete(index);
            conn.index = -1;
        }
    }

    saveAll() {
        return this._call(() => this.M._SoloServer_SaveAll());
    }

    // Last-resort save after a fatal error that did not come from the module
    // (an uncaught gateway exception). After a module fault (trap, abort) the
    // interrupted handler may have left half-applied state, so nothing is saved:
    // the last autosave and the per-disconnect saves stay as they are.
    emergencySave() {
        if (this.dead) {
            this.log('[game] module faulted: skipping the emergency SaveAll');
            return 0;
        }
        try {
            return this.M ? this.M._SoloServer_SaveAll() : 0;
        } catch (e) {
            this.log(`[game] emergency SaveAll failed: ${e && e.message}`);
            return -1;
        }
    }

    playerCount() {
        return this.M._SoloServer_GetPlayerCount();
    }

    // Drives SoloServer_Tick with the real elapsed time in steps of at most
    // TICK_STEP_MS, so 100 ms game timers neither drift nor drop overshoot.
    startTicking() {
        let last = performance.now();
        let pending = 0;
        this.lastTickAt = last;
        this.tickTimer = setInterval(() => {
            if (this.dead) return;
            const now = performance.now();
            this.lastTickAt = now;
            pending += now - last;
            last = now;
            if (pending > MAX_CATCH_UP_MS) {
                this.log(`[game] tick loop stalled: dropping ${Math.round(pending - MAX_CATCH_UP_MS)} ms of game time`);
                pending = MAX_CATCH_UP_MS;
            }
            const steps = [];
            while (pending >= 1) {
                const step = Math.min(TICK_STEP_MS, Math.floor(pending));
                steps.push(step);
                pending -= step;
            }
            if (!steps.length) return;
            try {
                this._call(() => { for (const s of steps) this.M._SoloServer_Tick(s); });
            } catch {
                // _call already reported the fatal error.
            }
        }, TICK_INTERVAL_MS);
    }

    stopTicking() {
        if (this.tickTimer) clearInterval(this.tickTimer);
        this.tickTimer = null;
    }

    // True while the module is alive and the tick loop ran recently (GET /healthz).
    healthy(now = performance.now()) {
        return !this.dead && this.tickTimer !== null && now - this.lastTickAt < HEALTHY_TICK_AGE_MS;
    }
}

module.exports = { Game, serverIp, TICK_STEP_MS, MAX_CATCH_UP_MS, HEALTHY_TICK_AGE_MS };
