'use strict';
// Regression test for the SOLO web target (CMake target `muserver`, the build
// that ships as web/muserver.*): legacy index-less API, MEMFS saves, solo rules.
//
//   MUSERVER_JS=<build-dir>/muserver.js node --test src/server/test/solo_web_target.test.cjs
//
// Defaults to web/muserver.js (the committed artifact). Point MUSERVER_JS at a
// fresh `ninja muserver` output to check that source changes keep solo behaviour.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const proto = require('../../../gateway/test/lib/mu-protocol.cjs');

const MUSERVER_JS = path.resolve(process.env.MUSERVER_JS || path.join(proto.REPO_DIR, 'web', 'muserver.js'));

test('solo web target keeps the legacy API and solo behaviour', async () => {
    const create = require(MUSERVER_JS);
    const dir = path.dirname(MUSERVER_JS);
    const M = await create({ locateFile: (f) => path.join(dir, f), print: () => {}, printErr: () => {} });

    const frames = [];
    M._SoloServer_SetSendCallback(M.addFunction((ptr, size) => {
        frames.push(Uint8Array.from(M.HEAPU8.subarray(ptr, ptr + size)));
    }, 'vii'));

    M._SoloServer_SetDifficulty(1);
    assert.equal(M.ccall('SoloServer_Init', 'number', ['string', 'string'], ['/Data', '/saves']), 1);
    assert.equal(M._SoloServer_GetDifficulty(), 1);

    let serial = 0;
    const send = (bytes) => {
        const ptr = M._malloc(bytes.length);
        M.HEAPU8.set(bytes, ptr);
        M._SoloServer_ReceiveClientPacket(ptr, bytes.length);
        M._free(ptr);
    };
    const sendC1 = (plain) => send(proto.frameC1(plain));
    const sendC3 = (plain) => send(proto.frameEncrypted(plain, serial++));
    const find = (head, sub, from) => frames.slice(from).map(proto.decodeServerFrame).filter((d) => d && d.head === head && d.sub === sub);

    let from = frames.length;
    const index = M.ccall('SoloServer_ConnectPlayer', 'number', ['string'], ['127.0.0.1']);
    assert.ok(index >= 9000);
    assert.equal(find(0xF1, 0x00, from).length, 1, 'greeting on the legacy callback');

    from = frames.length;
    sendC3(proto.loginPacket('solo', 'solo'));
    assert.equal(find(0xF1, 0x01, from)[0].payload[4], 1, 'solo login is accepted');

    from = frames.length;
    sendC1(proto.characterCreate('SoloKnight', 16));
    assert.equal(find(0xF3, 0x01, from)[0].payload[4], 1);
    from = frames.length;
    sendC1(proto.characterListRequest());
    assert.equal(find(0xF3, 0x00, from)[0].payload[4], 1);

    // Solo: DisconnectPlayer(0) means "current player".
    M._SoloServer_DisconnectPlayer(0);
    assert.equal(M._SoloServer_GetPlayerCount(), 0);

    // Solo keeps the account fallback: another login name sees the existing save.
    M.ccall('SoloServer_ConnectPlayer', 'number', ['string'], ['127.0.0.1']);
    serial = 0;
    from = frames.length;
    sendC3(proto.loginPacket('other', 'x'));
    assert.equal(find(0xF1, 0x01, from)[0].payload[4], 1);
    from = frames.length;
    sendC1(proto.characterListRequest());
    assert.equal(find(0xF3, 0x00, from)[0].payload[4], 1, 'solo account fallback still applies');

    // Solo: difficulty can still change at runtime.
    M._SoloServer_SetDifficulty(2);
    assert.equal(M._SoloServer_GetDifficulty(), 2);
});
