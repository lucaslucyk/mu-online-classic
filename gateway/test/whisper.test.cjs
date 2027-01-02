'use strict';
// Whispers (C1:02 name[10] message[60]) on the node build (gateway/dist). A
// target the GameServer does not find goes to the DataServer as a global
// whisper (GDGlobalWhisperSend, head 0x05 sub 0x01); the in-process one
// (src/server/Solo/SoloDataServer.cpp) answers "offline", and the GameServer
// sends C1:0C 00, which the client shows in red in the chat log:
// "<target>: <GlobalText[482]>". Upstream dropped the request: no answer.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const proto = require('./lib/mu-protocol.cjs');
const { startServer } = require('./lib/server-harness.cjs');

const DB_CLASS_DK = 16;
const LOGIN_OK = 1;

function whisperPacket(name, message) {
    const pkt = new Uint8Array(3 + 10 + 60);
    pkt[0] = 0xC1; pkt[1] = pkt.length; pkt[2] = 0x02;
    for (let i = 0; i < Math.min(name.length, 10); i++) pkt[3 + i] = name.charCodeAt(i);
    for (let i = 0; i < Math.min(message.length, 59); i++) pkt[13 + i] = message.charCodeAt(i);
    return pkt;
}

function login(srv, ip, account, name) {
    const index = srv.connect(ip);
    assert.equal(srv.bind(index, account), 1, `bind ${account}`);
    let from = srv.frames.length;
    assert.equal(srv.sendC3(index, proto.loginPacket('solo', 'solo')), 1);
    const r = srv.find(index, 0xF1, 0x01, from);
    assert.equal(r.length, 1);
    assert.equal(r[0].payload[4], LOGIN_OK, `${account} logs in`);
    assert.equal(srv.sendC1(index, proto.characterListRequest()), 1);
    from = srv.frames.length;
    assert.equal(srv.sendC1(index, proto.characterCreate(name, DB_CLASS_DK)), 1);
    assert.equal(srv.find(index, 0xF3, 0x01, from)[0].payload[4], 1, `${name} created`);
    from = srv.frames.length;
    assert.equal(srv.sendC1(index, proto.characterSelect(name)), 1);
    assert.equal(srv.find(index, 0xF3, 0x03, from).length, 1, `F3 03 character info for ${name}`);
    return index;
}

const heads = (srv, index, head, from) => srv.framesFor(index, from).filter((d) => d && d.head === head);

test('a whisper to an offline character answers "not connected" (node build)', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-whisper-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'Data');
    const saveDir = path.join(tmp, 'saves');
    const logDir = path.join(tmp, 'logs');
    fs.cpSync(path.join(proto.REPO_DIR, 'src', 'server', 'Data'), dataDir, { recursive: true });
    fs.mkdirSync(saveDir);
    fs.mkdirSync(logDir);

    const srv = await startServer({ dataDir, saveDir, logDir, difficulty: 1 });
    assert.equal(srv.initResult, 1);
    const A = login(srv, '10.0.0.1', 'alice', 'Talker1');
    const B = login(srv, '10.0.0.2', 'bob', 'Hearer1');
    for (let i = 0; i < 25; i++) srv.tick(100);

    // Offline (and never existed): C1:0C with MsgNumber 0 to the sender only.
    let from = srv.frames.length;
    assert.equal(srv.sendC1(A, whisperPacket('Nobody1', 'hello?')), 1);
    const answer = heads(srv, A, 0x0C, from);
    assert.equal(answer.length, 1, 'the sender gets one C1:0C');
    assert.deepEqual([...answer[0].payload.slice(0, 4)], [0xC1, 4, 0x0C, 0], 'C1:0C 00: the target is not connected');
    assert.equal(heads(srv, B, 0x02, from).length, 0, 'nobody else gets the whisper');

    // Online: the target gets the whisper and the sender no "offline".
    from = srv.frames.length;
    assert.equal(srv.sendC1(A, whisperPacket('Hearer1', 'hi there')), 1);
    assert.equal(heads(srv, A, 0x0C, from).length, 0, 'no "offline" for an online target');
    const got = heads(srv, B, 0x02, from);
    assert.equal(got.length, 1, 'the target gets the whisper');
    assert.equal(Buffer.from(got[0].payload).toString('latin1', 3, 10), 'Talker1');
});
