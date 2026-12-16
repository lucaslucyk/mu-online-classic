'use strict';
// Unit tests for the client byte-stream re-framing (gateway/lib/framing.cjs).

const test = require('node:test');
const assert = require('node:assert/strict');
const { FrameSplitter, FrameError, MAX_CLIENT_FRAME } = require('../lib/framing.cjs');

const c1 = (len, fill = 0) => { const b = Buffer.alloc(len, fill); b[0] = 0xC1; b[1] = len; return b; };
const c2 = (len, type = 0xC2) => { const b = Buffer.alloc(len); b[0] = type; b.writeUInt16BE(len, 1); return b; };

test('one frame per message passes through unchanged', () => {
    const s = new FrameSplitter();
    const f = c1(10, 7); f[0] = 0xC1; f[1] = 10;
    const out = s.push(f);
    assert.equal(out.length, 1);
    assert.deepEqual(out[0], f);
});

test('several frames in one message are split by header length', () => {
    const s = new FrameSplitter();
    const a = c1(4); const b = c2(300); const c = c1(49); c[0] = 0xC3; const d = c2(20, 0xC4);
    const out = s.push(Buffer.concat([a, b, c, d]));
    assert.deepEqual(out.map((f) => [f[0], f.length]), [[0xC1, 4], [0xC2, 300], [0xC3, 49], [0xC4, 20]]);
});

test('a frame split across messages (even inside the header) is reassembled', () => {
    const s = new FrameSplitter();
    const f = c2(500);
    for (let i = 3; i < 500; i++) f[i] = (i * 13) & 0xFF;
    assert.deepEqual(s.push(f.subarray(0, 1)), []);
    assert.deepEqual(s.push(f.subarray(1, 2)), []);
    assert.deepEqual(s.push(f.subarray(2, 200)), []);
    const out = s.push(Buffer.concat([f.subarray(200), c1(5)]));
    assert.equal(out.length, 2);
    assert.deepEqual(out[0], f);
    assert.equal(out[1].length, 5);
    assert.equal(s.partial.length, 0);
});

test('garbage and out-of-range sizes throw', () => {
    assert.throws(() => new FrameSplitter().push(Buffer.from([0x00, 4, 0, 0])), FrameError);
    assert.throws(() => new FrameSplitter().push(Buffer.from([0xC1, 2, 0])), FrameError, 'C1 below 3 bytes');
    assert.throws(() => new FrameSplitter().push(Buffer.from([0xC2, 0, 3])), FrameError, 'C2 below 4 bytes');
    assert.throws(() => new FrameSplitter().push(c2(MAX_CLIENT_FRAME + 1)), FrameError, 'above the GameServer limit');
    // Valid frame followed by garbage: the stream is unrecoverable.
    assert.throws(() => new FrameSplitter().push(Buffer.concat([c1(4), Buffer.from([0x55])])), FrameError);
});

test('the partial buffer never exceeds one frame', () => {
    const s = new FrameSplitter();
    const big = c2(MAX_CLIENT_FRAME);
    assert.deepEqual(s.push(big.subarray(0, MAX_CLIENT_FRAME - 1)), []);
    assert.ok(s.partial.length < MAX_CLIENT_FRAME);
    assert.equal(s.push(big.subarray(MAX_CLIENT_FRAME - 1)).length, 1);
});

test('a larger limit can be used for server frames', () => {
    const s = new FrameSplitter(0xFFFF);
    assert.equal(s.push(c2(5500, 0xC4)).length, 1);
});
