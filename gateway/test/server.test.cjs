'use strict';
// Multiplayer GameServer (gateway/dist/muserver-node.*) driven directly from
// Node, without the gateway. Run: node --test gateway/test/*.test.cjs

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const proto = require('./lib/mu-protocol.cjs');
const { startServer } = require('./lib/server-harness.cjs');

const DB_CLASS_DK = 16;
const LOGIN_OK = 1;

function listFilesRecursive(dir) {
    const out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) out.push(...listFilesRecursive(p)); else out.push(p);
    }
    return out.sort();
}

function loginResult(srv, index, from) {
    const r = srv.find(index, 0xF1, 0x01, from);
    assert.equal(r.length, 1, `expected one F1 01 login result for ${index}`);
    return r[0].payload[4];
}

function characterList(srv, index) {
    const from = srv.frames.length;
    assert.equal(srv.sendC1(index, proto.characterListRequest()), 1);
    const lists = srv.find(index, 0xF3, 0x00, from);
    assert.equal(lists.length, 1, 'expected one F3 00 character list');
    const p = lists[0].payload;
    return { count: p[4], text: Buffer.from(p).toString('latin1') };
}

function createCharacter(srv, index, name) {
    const from = srv.frames.length;
    assert.equal(srv.sendC1(index, proto.characterCreate(name, DB_CLASS_DK)), 1);
    const r = srv.find(index, 0xF3, 0x01, from);
    assert.equal(r.length, 1, 'expected one F3 01 create result');
    return r[0].payload[4];
}

function deleteCharacter(srv, index, name) {
    const pkt = new Uint8Array(24); // C1 F3 02: name[10] + 10-byte code
    pkt[0] = 0xC1; pkt[1] = pkt.length; pkt[2] = 0xF3; pkt[3] = 0x02;
    Buffer.from(name, 'latin1').copy(Buffer.from(pkt.buffer), 4);
    const from = srv.frames.length;
    assert.equal(srv.sendC1(index, pkt), 1);
    const r = srv.find(index, 0xF3, 0x02, from);
    assert.equal(r.length, 1, 'expected one F3 02 delete result');
    return r[0].payload[4];
}

// SDHP_CHARACTER_INFO_SAVE_SEND layout (natural alignment): account[11] at 8,
// name[11] at 19, Inventory[76][10] at 88.
const REC_ACCOUNT = 8;
const REC_NAME = 19;
const REC_INVENTORY = 88;
const ITEM_BYTES = 10;
const INVENTORY_SLOTS = 76;

function recordField(buf, off, len = 11) {
    const s = buf.toString('latin1', off, off + len);
    return s.slice(0, s.indexOf('\0') < 0 ? len : s.indexOf('\0'));
}

// Slots holding an item in a char_<name>.dat file.
function savedItemSlots(file) {
    const buf = fs.readFileSync(file);
    const slots = [];
    for (let i = 0; i < INVENTORY_SLOTS; i++) {
        const item = buf.subarray(REC_INVENTORY + i * ITEM_BYTES, REC_INVENTORY + (i + 1) * ITEM_BYTES);
        if (!item.every((b) => b === 0xFF)) slots.push(i);
    }
    return slots;
}

function setRecordAccount(file, account) {
    const buf = fs.readFileSync(file);
    buf.fill(0, REC_ACCOUNT, REC_ACCOUNT + 11);
    buf.write(account, REC_ACCOUNT, 'latin1');
    fs.writeFileSync(file, buf);
}

function login(srv, index, account) {
    const from = srv.frames.length;
    if (account !== null) assert.equal(srv.bind(index, account), 1, `bind ${account}`);
    // The web client always sends "solo"/"solo"; the bound account must win.
    assert.equal(srv.sendC3(index, proto.loginPacket('solo', 'solo')), 1);
    return loginResult(srv, index, from);
}

test('multiplayer server (node build)', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-mp-test-'));
    const dataDir = path.join(tmp, 'Data');
    const saveDir = path.join(tmp, 'saves');
    const logDir = path.join(tmp, 'logs');
    fs.cpSync(path.join(proto.REPO_DIR, 'src', 'server', 'Data'), dataDir, { recursive: true });
    fs.mkdirSync(saveDir);
    fs.mkdirSync(logDir);
    const dataFilesBefore = listFilesRecursive(dataDir);
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const srv = await startServer({ dataDir, saveDir, logDir, difficulty: 1 });
    let A; let B;

    await t.test('init with the difficulty fixed before Init', () => {
        assert.equal(srv.initResult, 1);
        assert.ok(srv.M._SoloServer_GetMonsterCount() > 0);
        assert.equal(srv.M._SoloServer_GetDifficulty(), 1);
        srv.M._SoloServer_SetDifficulty(2);
        assert.equal(srv.M._SoloServer_GetDifficulty(), 1, 'SetDifficulty after Init must be refused');
    });

    await t.test('two players get distinct indices and their own greeting', () => {
        const f0 = srv.frames.length;
        A = srv.connect('10.0.0.1');
        const f1 = srv.frames.length;
        B = srv.connect('10.0.0.2');
        assert.ok(A >= 9000 && B >= 9000 && A !== B, `indices ${A} ${B}`);

        const greetA = srv.frames.slice(f0, f1);
        const greetB = srv.frames.slice(f1);
        assert.equal(greetA.length, 1);
        assert.equal(greetB.length, 1);
        for (const [g, idx] of [[greetA[0], A], [greetB[0], B]]) {
            assert.equal(g.index, idx);
            const d = proto.decodeServerFrame(g.bytes);
            assert.equal(d.head, 0xF1);
            assert.equal(d.sub, 0x00);
            assert.equal(d.payload[4], 1, 'greeting result');
            assert.equal((d.payload[5] << 8) | d.payload[6], idx, 'greeting carries the same index');
        }
        assert.equal(srv.M._SoloServer_GetPlayerCount(), 2);
    });

    await t.test('session account binding is validated', () => {
        assert.equal(srv.bind(A, '../evil'), 0);
        assert.equal(srv.bind(A, ''), 0);
        assert.equal(srv.bind(A, 'abcdefghijk'), 0, '11 chars is too long');
        assert.equal(srv.bind(A, 'bad name'), 0);
        assert.equal(srv.bind(123, 'alice'), 0, 'not a user index');
        assert.equal(srv.bind(9999, 'alice'), 0, 'index not connected');
    });

    await t.test('login without a bound account fails, bound login succeeds', () => {
        const C = srv.connect('10.0.0.3');
        assert.equal(login(srv, C, null), 0, 'unbound index must get a failure code');
        assert.equal(srv.disconnects.includes(C), false);
        srv.disconnect(C);
        assert.deepEqual(srv.disconnects.slice(-1), [C], 'host-requested disconnect fires the callback');

        assert.equal(login(srv, A, 'alice'), LOGIN_OK);
        assert.equal(login(srv, B, 'bob'), LOGIN_OK);
        assert.equal(srv.bind(A, 'mallory'), 0, 'cannot rebind after login');
    });

    await t.test('the same account cannot log in twice', () => {
        const D = srv.connect('10.0.0.4');
        assert.equal(login(srv, D, 'alice'), 3);
        srv.disconnect(D);
    });

    await t.test('character create writes the file to the real save dir', () => {
        assert.equal(characterList(srv, A).count, 0);
        assert.equal(createCharacter(srv, A, 'Hero1'), 1);
        assert.ok(fs.existsSync(path.join(saveDir, 'char_Hero1.dat')));
        assert.ok(fs.existsSync(path.join(saveDir, 'account_alice.dat')));
        const list = characterList(srv, A);
        assert.equal(list.count, 1);
        assert.ok(list.text.includes('Hero1'));
        assert.deepEqual(fs.readdirSync(saveDir).filter((f) => f.endsWith('.tmp')), [], 'no temp files left');
    });

    await t.test('a failed account write leaves a deleted character in place', () => {
        assert.equal(createCharacter(srv, A, 'Hero2'), 1);
        const hero2 = path.join(saveDir, 'char_Hero2.dat');
        // The account file is replaced through account_alice.dat.tmp: a directory there makes the write fail.
        // Made and removed through the module FS, so its NODEFS node cache stays in sync.
        const blocker = '/saves/account_alice.dat.tmp';
        srv.M.FS.mkdir(blocker);
        try {
            assert.equal(deleteCharacter(srv, A, 'Hero2'), 0, 'delete reports failure');
            assert.ok(fs.existsSync(hero2), 'character file kept, so its name stays taken');
            assert.equal(characterList(srv, A).count, 2, 'still listed');
        } finally {
            srv.M.FS.rmdir(blocker);
        }
        assert.equal(deleteCharacter(srv, A, 'Hero2'), 1);
        assert.ok(!fs.existsSync(hero2));
        assert.equal(characterList(srv, A).count, 1);
    });

    await t.test('account fallback is gone: a new account sees no characters', () => {
        assert.equal(characterList(srv, B).count, 0);
    });

    await t.test('character names are unique (case-insensitive) and whitelisted', () => {
        assert.equal(createCharacter(srv, B, 'Hero1'), 0);
        assert.equal(createCharacter(srv, B, 'hero1'), 0);
        assert.equal(createCharacter(srv, B, '../x'), 0);
        assert.equal(createCharacter(srv, B, 'a/b'), 0);
        assert.equal(characterList(srv, B).count, 0);
        assert.ok(!fs.existsSync(path.join(saveDir, 'account_bob.dat')), 'failed creates do not write the account');
        assert.ok(!fs.existsSync(path.join(tmp, 'x.dat')));
    });

    await t.test("account B cannot load A's character (server disconnects B)", () => {
        const from = srv.frames.length;
        assert.equal(srv.sendC1(B, proto.characterSelect('Hero1')), 1);
        assert.equal(srv.find(B, 0xF3, 0x03, from).length, 0, 'no character info for B');
        assert.deepEqual(srv.disconnects.slice(-1), [B], 'server-initiated disconnect fires the callback');
        assert.equal(srv.sendC1(B, proto.characterListRequest()), 0, 'frames for a closed index are rejected');
    });

    await t.test('owner loads the character; /gm is refused for a normal player', () => {
        let from = srv.frames.length;
        assert.equal(srv.sendC1(A, proto.characterSelect('Hero1')), 1);
        assert.equal(srv.find(A, 0xF3, 0x03, from).length, 1, 'F3 03 character info for A');
        for (let i = 0; i < 5; i++) srv.tick(100);

        from = srv.frames.length;
        assert.equal(srv.sendC1(A, proto.chat('Hero1', '/gm')), 1);
        assert.ok(!srv.textFor(A, from).includes('You are now Administrator'), '/gm must not work without a GameMaster entry');
        from = srv.frames.length;
        assert.equal(srv.sendC1(A, proto.chat('Hero1', '/make 0 0 0 0 0 0 0')), 1);
        assert.ok(srv.textFor(A, from).includes('not allowed'), 'refusal notice is sent');
        assert.ok(!fs.existsSync(path.join(saveDir, 'item_serial.dat')), 'no item was created');

        // GameMaster=0 in Command.txt, but they act on any online player (/skin) or are GM tools.
        for (const cmd of ['/skin Hero1 7', '/clearinv']) {
            from = srv.frames.length;
            assert.equal(srv.sendC1(A, proto.chat('Hero1', cmd)), 1);
            assert.ok(srv.textFor(A, from).includes('not allowed'), `${cmd} is refused for a normal player`);
        }
        // A normal command still works.
        from = srv.frames.length;
        assert.equal(srv.sendC1(A, proto.chat('Hero1', '/re on')), 1);
        assert.ok(!srv.textFor(A, from).includes('not allowed'), '/re stays open');
    });

    await t.test('malformed and oversized frames are rejected without crashing', () => {
        const E = srv.connect('10.0.0.5');
        const send = (bytes) => srv.sendRaw(E, Uint8Array.from(bytes));
        assert.equal(send([]), 0, 'empty');
        assert.equal(send(new Uint8Array(5000).fill(0xC3)), 0, 'oversized C3 (stack buffer overflow before)');
        const big = new Uint8Array(20000); big[0] = 0xC4; big[1] = 20000 >> 8; big[2] = 20000 & 0xFF;
        assert.equal(send(big), 0, 'oversized C4 with matching header');
        assert.equal(send([0xC1, 0x10, 0xF3, 0x00]), 0, 'declared size larger than the frame');
        assert.equal(send([0xC1, 0x03, 0xF3, 0x00]), 0, 'declared size smaller than the frame');
        assert.equal(send([0xC1, 0x01]), 0, 'too short');
        assert.equal(send([0x00, 0x04, 0xF3, 0x00]), 0, 'unknown header');
        assert.equal(send([0xC3, 10, 1, 2, 3, 4, 5, 6, 7, 8]), 0, 'C3 body not a whole block');
        const garbage = new Uint8Array(24); garbage[0] = 0xC3; garbage[1] = 24;
        for (let i = 2; i < 24; i++) garbage[i] = (i * 37) & 0xFF;
        assert.equal(send(garbage), 0, 'C3 blocks that fail the checksum');
        const c2 = new Uint8Array(3000); c2[0] = 0xC2; c2[1] = 3000 >> 8; c2[2] = 3000 & 0xFF;
        assert.equal(send(c2), 0, 'C2 above the 2047-byte limit');
        assert.equal(srv.sendRaw(5, proto.frameC1(proto.characterListRequest())), 0, 'monster index');
        assert.equal(srv.sendRaw(9999, proto.frameC1(proto.characterListRequest())), 0, 'unconnected index');

        // Still alive and still serving E.
        srv.tick(100);
        assert.equal(login(srv, E, 'carol'), LOGIN_OK);
        assert.equal(characterList(srv, E).count, 0);
        srv.disconnect(E);
    });

    await t.test('a login packet in the wrong state closes the session and notifies the host', () => {
        const before = srv.disconnects.length;
        assert.equal(srv.sendC3(A, proto.loginPacket('solo', 'solo')), 1);
        assert.deepEqual(srv.disconnects.slice(before), [A]);
        assert.equal(srv.M._SoloServer_GetPlayerCount(), 0);
    });

    await t.test('logs land in the mounted /logs dir; /Data is never written', () => {
        const logs = listFilesRecursive(logDir).map((p) => path.relative(logDir, p));
        assert.ok(logs.some((p) => p.startsWith('LOG_CONNECT' + path.sep)), `logs: ${logs.join(', ')}`);
        assert.deepEqual(listFilesRecursive(dataDir), dataFilesBefore);
    });

    await t.test('restart with the same save dir: character persists, GameMaster.txt is honoured', async () => {
        assert.equal(srv.M._SoloServer_SaveAll(), 0);
        fs.writeFileSync(path.join(saveDir, 'GameMaster.txt'), '//Account\tName\tLevel\n"alice"\t"Hero1"\t2\nend\n');
        const charPath = path.join(saveDir, 'char_Hero1.dat');
        const charSize = fs.statSync(charPath).size;
        // The record is followed by the 8-byte {Reset, GrandReset} extension.
        const raw = fs.readFileSync(charPath);
        raw.writeUInt32LE(7, charSize - 8);
        fs.writeFileSync(charPath, raw);

        const srv2 = await startServer({ dataDir, saveDir, logDir, difficulty: 1 });
        assert.equal(srv2.initResult, 1);
        const A2 = srv2.connect('10.0.0.1');
        assert.equal(login(srv2, A2, 'alice'), LOGIN_OK);
        const list = characterList(srv2, A2);
        assert.equal(list.count, 1);
        assert.ok(list.text.includes('Hero1'));

        let from = srv2.frames.length;
        assert.equal(srv2.sendC1(A2, proto.characterSelect('Hero1')), 1);
        assert.equal(srv2.find(A2, 0xF3, 0x03, from).length, 1);
        assert.ok(srv2.textFor(A2, from).includes('You have: 7 Resets'), 'reset count loaded from the extension');

        from = srv2.frames.length;
        assert.equal(srv2.sendC1(A2, proto.chat('Hero1', '/gm')), 1);
        assert.ok(srv2.textFor(A2, from).includes('You are now Administrator'), 'listed GM can use /gm');

        // A GM item grant draws a serial from the persisted, monotonic counter.
        assert.equal(srv2.sendC1(A2, proto.chat('Hero1', '/make 0 1 0 0 0 0 0')), 1);
        const serialFile = path.join(saveDir, 'item_serial.dat');
        assert.ok(fs.existsSync(serialFile), 'item serial reservation persisted');
        assert.ok(fs.readFileSync(serialFile).readUInt32LE(0) > Math.floor(Date.now() / 1000), 'reservation is ahead of the time seed');

        // Another account still has no characters and cannot use /gm.
        const B2 = srv2.connect('10.0.0.2');
        assert.equal(login(srv2, B2, 'bob'), LOGIN_OK);
        assert.equal(characterList(srv2, B2).count, 0);

        assert.equal(srv2.M._SoloServer_SaveAll(), 1);
        const saved = fs.readFileSync(charPath);
        assert.equal(saved.length, charSize, 'save keeps the record + Reset extension');
        assert.equal(saved.readUInt32LE(charSize - 8), 7, 'Reset survives a character save');
        assert.equal(recordField(saved, REC_ACCOUNT), 'alice', 'record layout: account');
        assert.equal(recordField(saved, REC_NAME), 'Hero1', 'record layout: name');

        // /skin needs a GameMaster entry: bob (not listed) cannot re-skin alice's character.
        assert.equal(createCharacter(srv2, B2, 'BobDK'), 1);
        from = srv2.frames.length;
        assert.equal(srv2.sendC1(B2, proto.characterSelect('BobDK')), 1);
        assert.equal(srv2.find(B2, 0xF3, 0x03, from).length, 1);
        for (let i = 0; i < 25; i++) srv2.tick(100); // both reach OBJECT_PLAYING (state timer)
        from = srv2.frames.length;
        assert.equal(srv2.sendC1(B2, proto.chat('BobDK', '/skin Hero1 7')), 1);
        assert.ok(srv2.textFor(B2, from).includes('not allowed'), '/skin on another player is refused');

        // Shutdown save in the middle of a trade keeps the item placed in the trade window.
        const items = savedItemSlots(charPath).filter((s) => s >= 12);
        assert.ok(items.length >= 1, 'the /make item is in the inventory');
        assert.equal(srv2.sendC1(B2, proto.chat('BobDK', '/re on')), 1); // accept trade requests
        assert.equal(srv2.sendC1(A2, Uint8Array.of(0xC1, 5, 0x36, B2 >> 8, B2 & 0xFF)), 1);
        const resp = new Uint8Array(20); resp[0] = 0xC1; resp[1] = 20; resp[2] = 0x37; resp[3] = 1;
        assert.equal(srv2.sendC1(B2, resp), 1);
        from = srv2.frames.length;
        const move = new Uint8Array(14); move[0] = 0xC1; move[1] = 14; move[2] = 0x24;
        move[3] = 0; move[4] = items[0]; move[12] = 1; move[13] = 0; // inventory slot -> trade slot 0
        assert.equal(srv2.sendC1(A2, move), 1);
        assert.ok(srv2.framesFor(B2, from).some((d) => d && d.head === 0x39), 'bob sees the item in the trade window');
        assert.equal(srv2.M._SoloServer_SaveAll(), 2);
        assert.deepEqual(savedItemSlots(charPath).filter((s) => s >= 12), items, 'the traded item is saved in the inventory');

        // A record that names another account is never overwritten by this one.
        setRecordAccount(charPath, 'bob');
        srv2.M._SoloServer_SaveAll();
        assert.equal(recordField(fs.readFileSync(charPath), REC_ACCOUNT), 'bob', 'foreign record not overwritten');
        setRecordAccount(charPath, 'alice');

        srv2.disconnect(A2);
        srv2.disconnect(B2);
        assert.deepEqual(srv2.disconnects, [A2, B2]);
        assert.deepEqual(fs.readdirSync(saveDir).filter((f) => f.endsWith('.tmp')), []);

        // A listed character whose record names another account is not loaded.
        setRecordAccount(charPath, 'bob');
        const A3 = srv2.connect('10.0.0.1');
        assert.equal(login(srv2, A3, 'alice'), LOGIN_OK);
        from = srv2.frames.length;
        assert.equal(srv2.sendC1(A3, proto.characterSelect('Hero1')), 1);
        assert.equal(srv2.find(A3, 0xF3, 0x03, from).length, 0, 'foreign record refused');
        setRecordAccount(charPath, 'alice');
    });
});

test('a chat flood cannot grow a daily log file past its cap', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-mp-logcap-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'Data');
    const logDir = path.join(tmp, 'logs');
    fs.cpSync(path.join(proto.REPO_DIR, 'src', 'server', 'Data'), dataDir, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'saves'));
    fs.mkdirSync(logDir);
    const srv = await startServer({ dataDir, saveDir: path.join(tmp, 'saves'), logDir });
    srv.output.push = () => 0; // keep memory flat: ~180k stdout lines
    const A = srv.connect('10.0.0.1');
    assert.equal(login(srv, A, 'alice'), LOGIN_OK);
    characterList(srv, A);
    assert.equal(createCharacter(srv, A, 'Hero1'), 1);
    srv.sendC1(A, proto.characterSelect('Hero1'));
    const msg = proto.frameC1(proto.chat('Hero1', 'x'.repeat(59)));
    for (let i = 0; i < 90000; i++) {
        srv.sendRaw(A, msg);
        if (srv.frames.length > 1000) srv.frames.length = 0;
    }
    const dir = path.join(logDir, 'LOG_CHAT');
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1);
    const size = fs.statSync(path.join(dir, files[0])).size;
    const CAP = 8 * 1024 * 1024;
    assert.ok(size <= CAP + 200, `LOG_CHAT is ${size} bytes`);
    assert.ok(size > CAP - 200, 'the flood reached the cap');
    assert.ok(fs.readFileSync(path.join(dir, files[0]), 'latin1').endsWith('cap reached: further lines are dropped until tomorrow --\r\n'));
    srv.disconnect(A);
});
