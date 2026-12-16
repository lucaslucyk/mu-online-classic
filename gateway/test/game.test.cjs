'use strict';
// Unit tests for the module wrapper's tick loop and fatal-error handling
// (gateway/lib/game.cjs), with a fake module in place of the wasm.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Game, serverIp, TICK_STEP_MS, MAX_CATCH_UP_MS, HEALTHY_TICK_AGE_MS } = require('../lib/game.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const busyWait = (ms) => { const end = Date.now() + ms; while (Date.now() < end); };

function fakeGame(tick) {
    const logs = [];
    const fatals = [];
    const g = new Game({ log: (l) => logs.push(l), onFatal: (e) => fatals.push(e) });
    g.M = { _SoloServer_Tick: tick };
    return { g, logs, fatals };
}

test('serverIp: IPv4 as is, IPv6 as a stable 15-character token per /64', () => {
    assert.equal(serverIp('203.0.113.7'), '203.0.113.7');
    assert.equal(serverIp('::ffff:203.0.113.7'), '203.0.113.7');
    const a = serverIp('2001:db8:1:2::1');
    assert.match(a, /^v6:[0-9a-f]{12}$/);
    assert.equal(serverIp('2001:0db8:0001:0002:ffff:ffff:ffff:ffff'), a, 'same /64');
    assert.notEqual(serverIp('2001:db8:1:3::1'), a, 'another /64');
});

test('ticks follow real time in steps of at most 50 ms, catching up after a stall', async () => {
    const steps = [];
    const { g, logs } = fakeGame((ms) => steps.push(ms));
    g.startTicking();
    try {
        await sleep(300);
        busyWait(400); // a stall shorter than the catch-up cap
        await sleep(120);
        const total = steps.reduce((a, b) => a + b, 0);
        assert.ok(steps.every((s) => Number.isInteger(s) && s >= 1 && s <= TICK_STEP_MS), `steps ${steps}`);
        // ~820 ms of wall time; allow timer jitter but no lost or invented time.
        assert.ok(total >= 650 && total <= 1000, `total ${total}`);
        assert.ok(steps.filter((s) => s === TICK_STEP_MS).length >= 8, 'the stall was replayed as 50 ms steps');
        assert.equal(logs.length, 0);

        steps.length = 0;
        busyWait(MAX_CATCH_UP_MS + 600);
        await sleep(80);
        const caught = steps.reduce((a, b) => a + b, 0);
        assert.ok(caught <= MAX_CATCH_UP_MS + 150, `catch-up is capped (${caught})`);
        assert.ok(logs.some((l) => /stalled/.test(l)), 'the dropped time is logged');
    } finally {
        g.stopTicking();
    }
});

test('an exception from the module marks it dead and reports it once', async () => {
    const { g, fatals } = fakeGame(() => { throw new Error('Aborted(trap)'); });
    g.startTicking();
    await sleep(150);
    g.stopTicking();
    assert.equal(fatals.length, 1);
    assert.equal(g.dead, true);
    assert.throws(() => g._call(() => 1), /dead/);
});

test('healthy() only while ticking and alive', async () => {
    const { g } = fakeGame(() => {});
    assert.equal(g.healthy(), false, 'not ticking yet');
    g.startTicking();
    try {
        await sleep(120);
        assert.equal(g.healthy(), true);
        assert.equal(g.healthy(g.lastTickAt + HEALTHY_TICK_AGE_MS), false, 'a stale tick loop is unhealthy');
    } finally {
        g.stopTicking();
    }
    assert.equal(g.healthy(), false, 'stopped');

    const dead = fakeGame(() => { throw new Error('Aborted(trap)'); });
    dead.g.startTicking();
    await sleep(120);
    try {
        assert.equal(dead.g.healthy(), false, 'a faulted module is unhealthy');
    } finally {
        dead.g.stopTicking();
    }
});

test('callbacks cannot re-enter the module', () => {
    const { g } = fakeGame(() => {});
    assert.throws(() => g._call(() => g._call(() => 1)), /re-entrant/);
});

test('no emergency SaveAll after a module fault; one after a gateway-side error', () => {
    let saves = 0;
    const { g, logs } = fakeGame(() => { throw new Error('Aborted(trap)'); });
    g.M._SoloServer_SaveAll = () => ++saves;
    assert.equal(g.emergencySave(), 1, 'module healthy: the save runs');
    assert.throws(() => g._call(() => g.M._SoloServer_Tick(50)));
    assert.equal(g.dead, true);
    assert.equal(g.emergencySave(), 0);
    assert.equal(saves, 1, 'SaveAll was not called on the faulted module');
    assert.ok(logs.some((l) => /skipping the emergency SaveAll/.test(l)));
});
