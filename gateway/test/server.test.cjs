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
        assert.equal(srv.M._SoloServer_GetExpRate(), 100, 'Medium preset experience');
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
        // Dark Knight base stats (Data/Character/DefaultClassInfo.txt), not the Dark Wizard's.
        assert.deepEqual(savedCharacter(path.join(saveDir, 'char_Hero1.dat')).stats, [28, 20, 25, 10]);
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
        assert.ok(!srv.textFor(A, from).includes('Unknown command'));
        // A command the server does not have says so instead of vanishing.
        from = srv.frames.length;
        assert.equal(srv.sendC1(A, proto.chat('Hero1', '/follow Hero2')), 1);
        assert.ok(srv.textFor(A, from).includes('Unknown command: /follow'), 'unknown command notice');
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

        const srv2 = await startServer({ dataDir, saveDir, logDir, difficulty: 1, expRate: 300 });
        assert.equal(srv2.initResult, 1);
        // MU_EXP_RATE: experience replaced, the realm (drops, monsters, resets) kept.
        assert.equal(srv2.M._SoloServer_GetDifficulty(), 1);
        assert.equal(srv2.M._SoloServer_GetExpRate(), 300);
        srv2.M._SoloServer_SetExpRate(50);
        assert.equal(srv2.M._SoloServer_GetExpRate(), 300, 'SetExpRate after Init must be refused');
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

// More SDHP_CHARACTER_INFO_SAVE_SEND fields: Level (WORD) at 30, LevelUpPoint at 36,
// Experience at 40, Strength/Dexterity/Vitality/Energy (DWORD) from 48.
const REC_LEVEL = 30;
const REC_POINTS = 36;
const REC_EXPERIENCE = 40;
const REC_STATS = 48;

function savedCharacter(file) {
    const buf = fs.readFileSync(file);
    return {
        level: buf.readUInt16LE(REC_LEVEL),
        points: buf.readUInt32LE(REC_POINTS),
        experience: buf.readUInt32LE(REC_EXPERIENCE),
        stats: [0, 1, 2, 3].map((i) => buf.readUInt32LE(REC_STATS + i * 4)),
    };
}

// Last F3 E0 refresh (PMSG_NEW_CHARACTER_INFO_SEND: DWORD Level, LevelUpPoint,
// Experience, NextExperience, Strength, Dexterity, Vitality, Energy, ...) after `from`.
function characterInfoRefresh(srv, index, from) {
    const r = srv.find(index, 0xF3, 0xE0, from);
    assert.ok(r.length >= 1, `expected an F3 E0 character info refresh for ${index}`);
    const b = Buffer.from(r[r.length - 1].payload);
    return {
        level: b.readUInt32LE(4),
        points: b.readUInt32LE(8),
        experience: b.readUInt32LE(12),
        nextExperience: b.readUInt32LE(16),
        stats: [0, 1, 2, 3].map((i) => b.readUInt32LE(20 + i * 4)),
    };
}

function readDataValue(dataDir, file, key) {
    const m = fs.readFileSync(path.join(dataDir, file), 'latin1').match(new RegExp(`^${key}=(\\d+)`, 'm'));
    assert.ok(m, `${key} in ${file}`);
    return Number(m[1]);
}

test('Administrator-only /setlevel and /setstats (node build)', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-mp-gmset-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'Data');
    const saveDir = path.join(tmp, 'saves');
    const logDir = path.join(tmp, 'logs');
    fs.cpSync(path.join(proto.REPO_DIR, 'src', 'server', 'Data'), dataDir, { recursive: true });
    fs.mkdirSync(saveDir);
    fs.mkdirSync(logDir);
    // alice/AdminA is an Administrator (2), carol/GmCarol only a GameMaster (1), bob is not listed.
    fs.writeFileSync(path.join(saveDir, 'GameMaster.txt'),
        '//Account\tName\tLevel\n"alice"\t"AdminA"\t2\n"carol"\t"GmCarol"\t1\nend\n');

    const common = 'GameServerInfo - Common.dat';
    const maxLevel = readDataValue(dataDir, common, 'MaxCharacterLevel');
    const maxStat = readDataValue(dataDir, common, 'MaxStatPoint_AL0');
    const dkPoints = readDataValue(dataDir, common, 'DKLevelUpPoint');
    const dkRow = fs.readFileSync(path.join(dataDir, 'Character', 'DefaultClassInfo.txt'), 'latin1')
        .match(/^1\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m);
    assert.ok(dkRow, 'Dark Knight row in DefaultClassInfo.txt');
    const dkBase = dkRow.slice(1, 5).map(Number);

    const srv = await startServer({ dataDir, saveDir, logDir, difficulty: 1 });
    assert.equal(srv.initResult, 1);

    function enterWorld(ip, account, name) {
        const index = srv.connect(ip);
        assert.equal(login(srv, index, account), LOGIN_OK);
        characterList(srv, index);
        assert.equal(createCharacter(srv, index, name), 1);
        const from = srv.frames.length;
        assert.equal(srv.sendC1(index, proto.characterSelect(name)), 1);
        assert.equal(srv.find(index, 0xF3, 0x03, from).length, 1, `F3 03 character info for ${name}`);
        return index;
    }

    const A = enterWorld('10.0.0.1', 'alice', 'AdminA');
    const B = enterWorld('10.0.0.2', 'bob', 'BobDK');
    const C = enterWorld('10.0.0.3', 'carol', 'GmCarol');
    for (let i = 0; i < 25; i++) srv.tick(100); // all reach OBJECT_PLAYING (state timer)

    const fileA = path.join(saveDir, 'char_AdminA.dat');
    const fileB = path.join(saveDir, 'char_BobDK.dat');
    const fileC = path.join(saveDir, 'char_GmCarol.dat');
    const start = savedCharacter(fileA);
    const startB = savedCharacter(fileB);
    assert.equal(start.level, 1);

    // Sends `message` as `name` on index; returns the notice text it got back.
    function command(index, name, message) {
        const from = srv.frames.length;
        assert.equal(srv.sendC1(index, proto.chat(name, message)), 1);
        return { from, text: srv.textFor(index, from) };
    }

    await t.test('a normal player and a level-1 GameMaster are refused', () => {
        const beforeB = savedCharacter(fileB);
        const beforeC = savedCharacter(fileC);
        const beforeA = savedCharacter(fileA);
        for (const [index, name] of [[B, 'BobDK'], [C, 'GmCarol']]) {
            for (const cmd of ['/setlevel 50', '/setstats 100 100 100 100', '/setlevel 50 AdminA', '/setstats 100 100 100 100 AdminA']) {
                const r = command(index, name, cmd);
                assert.ok(r.text.includes('not allowed'), `${cmd} is refused for ${name}`);
                assert.equal(srv.find(index, 0xF3, 0xE0, r.from).length, 0, `${cmd} sends no refresh to ${name}`);
            }
        }
        assert.deepEqual(savedCharacter(fileB), beforeB);
        assert.deepEqual(savedCharacter(fileC), beforeC);
        assert.deepEqual(savedCharacter(fileA), beforeA);
    });

    await t.test('the Administrator sets their own level', () => {
        let r = command(A, 'AdminA', '/setlevel 100');
        assert.ok(r.text.includes('AdminA is now level 100'), r.text);
        let saved = savedCharacter(fileA);
        assert.equal(saved.level, 100, 'saved right away');
        assert.equal(saved.points, start.points + 99 * dkPoints, `${dkPoints} points per Dark Knight level`);
        assert.ok(saved.experience > 0, 'experience moved to the base of level 100');
        assert.deepEqual(saved.stats, start.stats, '/setlevel keeps the stats');
        let info = characterInfoRefresh(srv, A, r.from);
        assert.deepEqual([info.level, info.points, info.experience], [100, saved.points, saved.experience]);
        assert.ok(info.nextExperience > info.experience);
        assert.equal(srv.find(A, 0xF3, 0x05, r.from).length, 1, 'F3 05 level-up refresh');
        const exp100 = saved.experience;

        r = command(A, 'AdminA', '/setlevel 50');
        saved = savedCharacter(fileA);
        assert.equal(saved.level, 50);
        assert.equal(saved.points, start.points + 49 * dkPoints, 'lowering the level takes the points back');
        assert.ok(saved.experience > 0 && saved.experience < exp100);
        info = characterInfoRefresh(srv, A, r.from);
        assert.deepEqual([info.level, info.points, info.experience], [50, saved.points, saved.experience]);

        // Spend points (/str is open to everyone), then lower the level: the points clamp at 0.
        command(A, 'AdminA', '/setlevel 10');
        assert.equal(savedCharacter(fileA).points, start.points + 9 * dkPoints);
        r = command(A, 'AdminA', `/str ${start.points + 9 * dkPoints}`);
        assert.ok(!r.text.includes('not allowed'));
        assert.ok(srv.M._SoloServer_SaveAll() >= 1, '/str does not save by itself');
        assert.equal(savedCharacter(fileA).points, 0, 'all points spent');
        r = command(A, 'AdminA', '/setlevel 1');
        saved = savedCharacter(fileA);
        assert.deepEqual([saved.level, saved.points, saved.experience], [1, 0, 0], 'points never go negative');
        assert.deepEqual(characterInfoRefresh(srv, A, r.from).points, 0);
    });

    await t.test('the Administrator sets their own stats', () => {
        const before = savedCharacter(fileA);
        const stats = [dkBase[0] + 10, dkBase[1] + 20, 300, maxStat];
        const r = command(A, 'AdminA', `/setstats ${stats.join(' ')}`);
        assert.ok(r.text.includes(`AdminA stats set to ${stats.join('/')}`), r.text);
        const saved = savedCharacter(fileA);
        assert.deepEqual(saved.stats, stats, 'saved right away');
        assert.equal(saved.points, before.points, '/setstats keeps LevelUpPoint');
        assert.equal(saved.level, before.level);
        const info = characterInfoRefresh(srv, A, r.from);
        assert.deepEqual(info.stats, stats);
        assert.equal(info.points, before.points);
        assert.ok(srv.find(A, 0xF3, 0xE1, r.from).length >= 1, 'F3 E1 recalculated attributes');

        // The class base values are the lower bound and are accepted.
        command(A, 'AdminA', `/setstats ${dkBase.join(' ')}`);
        assert.deepEqual(savedCharacter(fileA).stats, dkBase);
    });

    await t.test('out-of-range values and unknown targets are rejected', () => {
        const before = savedCharacter(fileA);
        for (const cmd of ['/setlevel', '/setlevel 0', '/setlevel -5', `/setlevel ${maxLevel + 1}`, '/setlevel abc']) {
            const r = command(A, 'AdminA', cmd);
            assert.ok(r.text.includes(`Usage: /setlevel <1-${maxLevel}>`), `${cmd}: ${r.text}`);
            assert.equal(srv.find(A, 0xF3, 0xE0, r.from).length, 0);
        }
        const tooLow = [dkBase[0] - 1, dkBase[1], dkBase[2], dkBase[3]];
        const tooHigh = [dkBase[0], dkBase[1], dkBase[2], maxStat + 1];
        for (const [stats, label] of [[tooLow, 'Strength'], [tooHigh, 'Energy']]) {
            const r = command(A, 'AdminA', `/setstats ${stats.join(' ')}`);
            assert.ok(r.text.includes(`${label} of AdminA must be`), r.text);
            assert.ok(r.text.includes('Usage: /setstats'), r.text);
        }
        let r = command(A, 'AdminA', '/setstats');
        assert.ok(r.text.includes('Strength of AdminA must be'), 'missing values are rejected');
        r = command(A, 'AdminA', '/setlevel 10 NoSuchChar');
        assert.ok(r.text.includes('Character NoSuchChar is not online'), r.text);
        r = command(A, 'AdminA', '/setstats 40 40 40 40 NoSuchChar');
        assert.ok(r.text.includes('Character NoSuchChar is not online'), r.text);
        // A longer name must not match the 10-character prefix of a real one.
        r = command(A, 'AdminA', '/setlevel 10 BobDKBobDKx');
        assert.ok(r.text.includes('is not online'), r.text);
        assert.deepEqual(savedCharacter(fileA), before, 'nothing changed');
        assert.deepEqual(savedCharacter(fileB), startB, 'nothing changed');
    });

    await t.test('the Administrator targets another online character', () => {
        let r = command(A, 'AdminA', '/setlevel 60 BobDK');
        assert.ok(r.text.includes('BobDK is now level 60'), r.text);
        let saved = savedCharacter(fileB);
        assert.equal(saved.level, 60);
        assert.equal(saved.points, startB.points + 59 * dkPoints);
        let info = characterInfoRefresh(srv, B, r.from);
        assert.deepEqual([info.level, info.points, info.experience], [60, saved.points, saved.experience]);
        assert.ok(srv.textFor(B, r.from).includes('AdminA set your level to 60'), 'the target is notified');
        assert.equal(srv.find(A, 0xF3, 0xE0, r.from).length, 0, 'the caller is not refreshed');
        assert.equal(savedCharacter(fileA).level, 1, "the caller's level is untouched");

        r = command(A, 'AdminA', `/setlevel ${maxLevel} BobDK`);
        saved = savedCharacter(fileB);
        assert.equal(saved.level, maxLevel, 'the max level is accepted');
        assert.equal(saved.points, startB.points + (maxLevel - 1) * dkPoints);

        const stats = [40, 30, 50, 20].map((v, i) => Math.max(v, dkBase[i]));
        r = command(A, 'AdminA', `/setstats ${stats.join(' ')} BobDK`);
        assert.ok(r.text.includes(`BobDK stats set to ${stats.join('/')}`), r.text);
        saved = savedCharacter(fileB);
        assert.deepEqual(saved.stats, stats);
        assert.equal(saved.points, startB.points + (maxLevel - 1) * dkPoints, '/setstats keeps LevelUpPoint');
        info = characterInfoRefresh(srv, B, r.from);
        assert.deepEqual(info.stats, stats);
        assert.ok(srv.textFor(B, r.from).includes(`AdminA set your stats to ${stats.join('/')}`), 'the target is notified');
        assert.deepEqual(savedCharacter(fileA).stats, dkBase, "the caller's stats are untouched");
    });

    await t.test('the commands are written to the command log', () => {
        const dir = path.join(logDir, 'LOG_COMMAND');
        const text = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'latin1')).join('\n');
        assert.ok(text.includes('[CommandSetLevel][alice][AdminA] - (Target: BobDK, Level: 1 -> 60'), text);
        assert.ok(text.includes('[CommandSetStats][alice][AdminA] - (Target: BobDK'), text);
    });

    srv.disconnect(A);
    srv.disconnect(B);
    srv.disconnect(C);
});

test('a Horn of Uniria collects the zen on the ground near its owner (node build)', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-mp-uniria-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'Data');
    const saveDir = path.join(tmp, 'saves');
    const logDir = path.join(tmp, 'logs');
    fs.cpSync(path.join(proto.REPO_DIR, 'src', 'server', 'Data'), dataDir, { recursive: true });
    fs.mkdirSync(saveDir);
    fs.mkdirSync(logDir);
    fs.writeFileSync(path.join(saveDir, 'GameMaster.txt'),
        '//Account\tName\tLevel\n"alice"\t"AdminA"\t2\n"carol"\t"GmCarol"\t2\nend\n');
    // A Box of Luck always drops its 20000 zen (its item section removed).
    const bag = path.join(dataDir, 'EventItemBag', '000 - Box of Luck.txt');
    const text = fs.readFileSync(bag, 'latin1');
    const itemRow = /^0\s+4\s+5000\s+0\s+0\s+1\s+1\s+1\s+1\s*$/m;
    assert.match(text, itemRow);
    assert.match(text, /^0\s+99\s+5000\s+20000\s/m);
    fs.writeFileSync(bag, text.replace(itemRow, ''), 'latin1');

    const srv = await startServer({ dataDir, saveDir, logDir, difficulty: 1 });
    assert.equal(srv.initResult, 1);

    // Returns { index, x, y } from the F3 03 character info (X, Y after the header).
    function enterWorld(ip, account, name) {
        const index = srv.connect(ip);
        assert.equal(login(srv, index, account), LOGIN_OK);
        characterList(srv, index);
        assert.equal(createCharacter(srv, index, name), 1);
        const from = srv.frames.length;
        assert.equal(srv.sendC1(index, proto.characterSelect(name)), 1);
        const info = srv.find(index, 0xF3, 0x03, from);
        assert.equal(info.length, 1, `F3 03 character info for ${name}`);
        return { index, x: info[0].payload[4], y: info[0].payload[5] };
    }
    // The money of every C3 22 FE (zen update) sent to index after `from`.
    const moneyUpdates = (index, from) => srv.framesFor(index, from)
        .filter((d) => d && d.head === 0x22 && d.sub === 0xFE)
        .map((d) => Buffer.from(d.payload).readUInt32BE(4));
    const tickSeconds = (s) => { for (let i = 0; i < s * 10; i++) srv.tick(100); };
    // Inventory slot of the item a /make just created (the save lists the slots in use).
    function make(index, name, args, charFile) {
        const before = fs.existsSync(charFile) ? savedItemSlots(charFile) : [];
        assert.equal(srv.sendC1(index, proto.chat(name, `/make ${args}`)), 1);
        srv.M._SoloServer_SaveAll();
        const added = savedItemSlots(charFile).filter((s) => !before.includes(s));
        assert.equal(added.length, 1, `/make ${args} adds one item`);
        return added[0];
    }

    const A = enterWorld('10.0.0.1', 'alice', 'AdminA');
    const C = enterWorld('10.0.0.3', 'carol', 'GmCarol');
    tickSeconds(3); // both reach OBJECT_PLAYING (state timer)
    assert.equal(srv.sendC1(A.index, proto.chat('AdminA', '/setlevel 50')), 1);
    const uniria = make(A.index, 'AdminA', '13 2 0 0 0 0 0', path.join(saveDir, 'char_AdminA.dat'));
    const box = make(C.index, 'GmCarol', '14 11 0 0 0 0 0', path.join(saveDir, 'char_GmCarol.dat'));
    const box2 = make(C.index, 'GmCarol', '14 11 0 0 0 0 0', path.join(saveDir, 'char_GmCarol.dat'));

    // Carol (no Uniria) opens a Box of Luck next to Alice: its zen lies on the ground.
    let from = srv.frames.length;
    assert.equal(srv.sendC1(C.index, Uint8Array.of(0xC1, 6, 0x23, A.x, A.y, box)), 1);
    const dropped = srv.find(C.index, 0x23, 1, from);
    assert.equal(dropped.length, 1, 'the box is dropped and opened');
    tickSeconds(3);
    assert.deepEqual(moneyUpdates(A.index, from), [], 'without a Uniria the zen stays on the ground');
    assert.deepEqual(moneyUpdates(C.index, from), [], 'nobody else collects it');

    // Alice equips the Uniria: the zen near her is hers within the next second pass.
    const move = new Uint8Array(14); move[0] = 0xC1; move[1] = 14; move[2] = 0x24;
    move[3] = 0; move[4] = uniria; move[12] = 0; move[13] = 8; // inventory slot -> helper slot 8
    from = srv.frames.length;
    assert.equal(srv.sendC1(A.index, move), 1);
    const moved = srv.framesFor(A.index, from).filter((d) => d && d.head === 0x24);
    assert.ok(moved.length >= 1 && moved[0].payload[3] !== 0xFF, 'the Uniria is equipped');
    tickSeconds(3);
    const first = moneyUpdates(A.index, from);
    assert.equal(first.length, 1, 'the Uniria collects the box zen once');
    assert.ok(first[0] >= 20000, `Alice has the 20000 zen (${first[0]})`);
    assert.deepEqual(moneyUpdates(C.index, from), []);

    // With the Uniria on, the next box's zen is collected too: exactly its 20000.
    from = srv.frames.length;
    assert.equal(srv.sendC1(C.index, Uint8Array.of(0xC1, 6, 0x23, A.x, A.y, box2)), 1);
    assert.equal(srv.find(C.index, 0x23, 1, from).length, 1, 'the second box is dropped and opened');
    tickSeconds(2);
    assert.deepEqual(moneyUpdates(A.index, from), [first[0] + 20000]);
    assert.deepEqual(moneyUpdates(C.index, from), []);

    srv.disconnect(A.index);
    srv.disconnect(C.index);
});

test('skill hotkeys and options survive a reconnect (node build)', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-mp-options-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const saveDir = path.join(tmp, 'saves');
    const logDir = path.join(tmp, 'logs');
    fs.mkdirSync(saveDir);
    fs.mkdirSync(logDir);
    const srv = await startServer({ dataDir: path.join(proto.REPO_DIR, 'src', 'server', 'Data'), saveDir, logDir, difficulty: 1 });
    assert.equal(srv.initResult, 1);

    // The F3 30 options the server sends after the character select.
    function select(index, name) {
        const from = srv.frames.length;
        assert.equal(srv.sendC1(index, proto.characterSelect(name)), 1);
        const opts = srv.find(index, 0xF3, 0x30, from);
        assert.equal(opts.length, 1, `one F3 30 options packet for ${name}`);
        return Array.from(opts[0].payload.slice(4, 19));
    }

    let A = srv.connect('10.0.0.1');
    assert.equal(login(srv, A, 'alice'), LOGIN_OK);
    characterList(srv, A);
    assert.equal(createCharacter(srv, A, 'HotKeys'), 1);
    assert.deepEqual(select(A, 'HotKeys'), [...Array(10).fill(0xFF), 0, 0, 0, 0, 0], 'no saved options yet');

    // The client sends its options on the way out (menu exit / character select).
    const options = [0xFF, 19, 0xFF, 41, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x05, 64, 65, 66, 0x2A];
    assert.equal(srv.sendC1(A, Uint8Array.of(0xC1, 19, 0xF3, 0x30, ...options)), 1);
    const optFile = path.join(saveDir, 'option_HotKeys.dat');
    assert.deepEqual(Array.from(fs.readFileSync(optFile)), options);
    srv.disconnect(A);

    A = srv.connect('10.0.0.1');
    assert.equal(login(srv, A, 'alice'), LOGIN_OK);
    characterList(srv, A);
    assert.deepEqual(select(A, 'HotKeys'), options, 'the saved options come back');
    srv.disconnect(A);

    // Deleting the character removes its options too.
    A = srv.connect('10.0.0.1');
    assert.equal(login(srv, A, 'alice'), LOGIN_OK);
    characterList(srv, A);
    assert.equal(deleteCharacter(srv, A, 'HotKeys'), 1);
    assert.equal(fs.existsSync(optFile), false, 'option file removed with the character');
    srv.disconnect(A);
});

test('the chaos machine rate drops again when an item is taken out (node build)', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-mp-chaosrate-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const saveDir = path.join(tmp, 'saves');
    const logDir = path.join(tmp, 'logs');
    fs.mkdirSync(saveDir);
    fs.mkdirSync(logDir);
    fs.writeFileSync(path.join(saveDir, 'GameMaster.txt'), '//Account\tName\tLevel\n"alice"\t"Mixer"\t2\nend\n');
    // A second Chaos Goblin in Lorencia, next to where a new Dark Knight starts (125,125).
    const dataDir = path.join(tmp, 'Data');
    fs.cpSync(path.join(proto.REPO_DIR, 'src', 'server', 'Data'), dataDir, { recursive: true });
    const spots = path.join(dataDir, 'Monster', 'MonsterSetBase.txt');
    const spotText = fs.readFileSync(spots, 'latin1');
    const goblinRow = /^238\t3\t0\t180\t103\t1\t.*$/m;
    assert.match(spotText, goblinRow);
    fs.writeFileSync(spots, spotText.replace(goblinRow, (row) => `${row}\n238\t0\t0\t127\t125\t1\t// test`), 'latin1');
    const srv = await startServer({ dataDir, saveDir, logDir, difficulty: 1 });
    assert.equal(srv.initResult, 1);
    const tickSeconds = (s) => { for (let i = 0; i < s * 10; i++) srv.tick(100); };
    const charFile = path.join(saveDir, 'char_Mixer.dat');

    const A = srv.connect('10.0.0.1');
    assert.equal(login(srv, A, 'alice'), LOGIN_OK);
    characterList(srv, A);
    assert.equal(createCharacter(srv, A, 'Mixer'), 1);
    let from = srv.frames.length;
    assert.equal(srv.sendC1(A, proto.characterSelect('Mixer')), 1);
    const info = srv.find(A, 0xF3, 0x03, from);
    assert.deepEqual([info[0].payload[4], info[0].payload[5]], [125, 125], 'a new Dark Knight starts at 125,125');
    tickSeconds(3);
    function make(args) {
        const before = fs.existsSync(charFile) ? savedItemSlots(charFile) : [];
        assert.equal(srv.sendC1(A, proto.chat('Mixer', `/make ${args}`)), 1);
        srv.M._SoloServer_SaveAll();
        const added = savedItemSlots(charFile).filter((x) => !before.includes(x));
        assert.equal(added.length, 1, `/make ${args} adds one item`);
        return added[0];
    }
    const chaos = make('12 15 0 0 0 0 0');
    const sword = make('0 0 4 0 0 1 0'); // Kris +4 +4 option: a chaos item mix item
    const bless = make('14 13 0 0 0 0 0');

    // C2 13 monster viewport: count at 4, 12-byte entries from 5 (index hi/lo, class, .., x, y).
    let goblin = -1;
    for (const d of srv.framesFor(A, from).filter((f) => f && f.head === 0x13)) {
        const p = Buffer.from(d.payload);
        for (let i = 0, o = 5; i < p[4]; i++, o += 12) {
            if (p[o + 2] === 238 && p[o + 6] === 127 && p[o + 7] === 125) goblin = ((p[o] & 0x7F) << 8) | p[o + 1];
        }
    }
    assert.ok(goblin > 0, 'the Chaos Goblin is in the viewport');
    from = srv.frames.length;
    assert.equal(srv.sendC1(A, Uint8Array.of(0xC1, 5, 0x30, goblin >> 8, goblin & 0xFF)), 1);
    assert.ok(srv.framesFor(A, from).some((d) => d && d.head === 0x30 && d.payload[3] === 3), 'the chaos machine opens');

    const INVENTORY = 0, CHAOS = 3;
    function move(srcFlag, srcSlot, dstFlag, dstSlot) {
        const pkt = new Uint8Array(14); pkt[0] = 0xC1; pkt[1] = 14; pkt[2] = 0x24;
        pkt[3] = srcFlag; pkt[4] = srcSlot; pkt[12] = dstFlag; pkt[13] = dstSlot;
        const at = srv.frames.length;
        assert.equal(srv.sendC1(A, pkt), 1);
        const reply = srv.framesFor(A, at).filter((d) => d && d.head === 0x24);
        assert.ok(reply.length >= 1 && reply[0].payload[3] !== 0xFF, `move ${srcFlag}:${srcSlot} -> ${dstFlag}:${dstSlot}`);
        return at;
    }
    // C1 0C 88: rate u32 at 4, money u32 at 8.
    const rates = (at) => srv.framesFor(A, at).filter((d) => d && d.head === 0x88).map((d) => Buffer.from(d.payload).readUInt32LE(4));
    function query() {
        const at = srv.frames.length;
        assert.equal(srv.sendC1(A, Uint8Array.of(0xC1, 8, 0x88, 0, 1, 0, 0, 0)), 1); // CHAOS_MIX_CHAOS_ITEM
        return at;
    }

    // Each item the client puts in is answered at once (the move came first).
    move(INVENTORY, chaos, CHAOS, 2);
    move(INVENTORY, sword, CHAOS, 0);
    let at = query();
    const withSword = rates(at);
    assert.equal(withSword.length, 1, 'answered right after a move');
    assert.ok(withSword[0] > 0, `Chaos + Kris +4 has a rate (${withSword[0]})`);
    move(INVENTORY, bless, CHAOS, 4);
    at = query();
    const withBless = rates(at);
    assert.equal(withBless.length, 1);
    assert.ok(withBless[0] >= withSword[0]);

    // Picking the Kris up asks while the server still has it: held, then answered
    // after the move out, with the rate of the box without it.
    at = query();
    assert.deepEqual(rates(at), [], 'a query with no box change waits');
    move(CHAOS, 0, INVENTORY, sword);
    assert.deepEqual(rates(at), [0], 'the answer after the move has no Kris: no chaos item mix');
    at = query();
    assert.deepEqual(rates(at), [], 'the next pickup query waits again');

    // Putting it back answers the held query with the full box, and the client's
    // next query (its grid changed again) is answered at once.
    move(INVENTORY, sword, CHAOS, 0);
    assert.deepEqual(rates(at), withBless);
    at = query();
    assert.deepEqual(rates(at), withBless);

    // Closing and opening the machine again starts fresh.
    assert.equal(srv.sendC1(A, Uint8Array.of(0xC1, 3, 0x87)), 1);
    assert.equal(srv.sendC1(A, Uint8Array.of(0xC1, 5, 0x30, goblin >> 8, goblin & 0xFF)), 1);
    at = query();
    assert.equal(rates(at).length, 1, 'the first query after opening is answered');
    srv.disconnect(A);
});

test('the Golden Archer keeps the registered Renas (node build)', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-mp-archer-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const saveDir = path.join(tmp, 'saves');
    const logDir = path.join(tmp, 'logs');
    fs.mkdirSync(saveDir);
    fs.mkdirSync(logDir);
    fs.writeFileSync(path.join(saveDir, 'GameMaster.txt'), '//Account\tName\tLevel\n"alice"\t"Archer"\t2\nend\n');
    const srv = await startServer({ dataDir: path.join(proto.REPO_DIR, 'src', 'server', 'Data'), saveDir, logDir, difficulty: 1 });
    assert.equal(srv.initResult, 1);
    const tickSeconds = (s) => { for (let i = 0; i < s * 10; i++) srv.tick(100); };
    const charFile = path.join(saveDir, 'char_Archer.dat');
    const archerFile = path.join(saveDir, 'archer_alice.dat');

    // Logs in and returns { index, from } (frames from the character select on).
    function enter(create) {
        const index = srv.connect('10.0.0.1');
        assert.equal(login(srv, index, 'alice'), LOGIN_OK);
        let from = srv.frames.length;
        characterList(srv, index);
        // The values load with the character list; their C1 97 00 (exchange
        // settings) turns on the client's Golden Archer window.
        assert.equal(srv.find(index, 0x97, 0x00, from).length, 1, 'the Golden Archer settings reach the client');
        if (create) assert.equal(createCharacter(srv, index, 'Archer'), 1);
        from = srv.frames.length;
        assert.equal(srv.sendC1(index, proto.characterSelect('Archer')), 1);
        tickSeconds(3);
        return { index, from };
    }
    // Opens the Golden Archer next to the Lorencia start (130,127) and returns its C1 94.
    function talk(A) {
        let archer = -1;
        for (const d of srv.framesFor(A.index, A.from).filter((f) => f && f.head === 0x13)) {
            const p = Buffer.from(d.payload);
            for (let i = 0, o = 5; i < p[4]; i++, o += 12) {
                if (p[o + 2] === 236 && p[o + 6] === 130 && p[o + 7] === 127) archer = ((p[o] & 0x7F) << 8) | p[o + 1];
            }
        }
        assert.ok(archer > 0, 'the Golden Archer is in the viewport');
        const at = srv.frames.length;
        assert.equal(srv.sendC1(A.index, Uint8Array.of(0xC1, 5, 0x30, archer >> 8, archer & 0xFF)), 1);
        const open = srv.framesFor(A.index, at).filter((d) => d && d.head === 0x94);
        assert.equal(open.length, 1, 'the Golden Archer window opens');
        return Buffer.from(open[0].payload);
    }
    function register(A) {
        const at = srv.frames.length;
        assert.equal(srv.sendC1(A.index, Uint8Array.of(0xC1, 4, 0x95, 0)), 1); // Rena collector
        const r = srv.framesFor(A.index, at).filter((d) => d && d.head === 0x95);
        assert.equal(r.length, 1, 'C1 95 register answer');
        return Buffer.from(r[0].payload).readInt16LE(4);
    }

    let A = enter(true);
    for (let i = 0; i < 2; i++) {
        assert.equal(srv.sendC1(A.index, proto.chat('Archer', '/make 14 21 0 0 0 0 0')), 1); // Rena
    }
    let open = talk(A);
    assert.equal(open[3], 0, 'Lorencia: Rena collector');
    assert.equal(open.readInt16LE(4), 0);
    assert.equal(register(A), 1);
    assert.equal(register(A), 2);
    assert.equal(register(A), -1, 'no Rena left');
    assert.equal(fs.readFileSync(archerFile).readInt32LE(0), 2, 'the Rena count is saved');
    srv.M._SoloServer_SaveAll();
    srv.disconnect(A.index);

    A = enter(false);
    open = talk(A);
    assert.equal(open.readInt16LE(4), 2, 'the Renas survive a relog');
    srv.disconnect(A.index);
});

test('/hhstart starts and ends the Happy Hour for everybody (node build)', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-mp-hh-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'Data');
    const saveDir = path.join(tmp, 'saves');
    const logDir = path.join(tmp, 'logs');
    fs.cpSync(path.join(proto.REPO_DIR, 'src', 'server', 'Data'), dataDir, { recursive: true });
    fs.mkdirSync(saveDir);
    fs.mkdirSync(logDir);
    // alice/GmAlice is a GameMaster (1); bob is not listed.
    fs.writeFileSync(path.join(saveDir, 'GameMaster.txt'),
        '//Account\tName\tLevel\n"alice"\t"GmAlice"\t1\nend\n');
    // The daily Happy Hours (12:45 and 20:45) must not be running already:
    // schedule them in 2000 only.
    const bonus = path.join(dataDir, 'Event', 'BonusManager.dat');
    const text = fs.readFileSync(bonus, 'latin1');
    const daily = /^0\s+\*\s+\*\s+\*\s+\*\s+(12|20)\s+45\s+0\s*$/gm;
    assert.equal(text.match(daily)?.length, 2, 'the 12:45 and 20:45 Happy Hours');
    assert.match(text, /"Happy Hour"/);
    fs.writeFileSync(bonus, text.replace(daily, '0\t2000\t1\t1\t*\t$1\t45\t0'), 'latin1');

    const srv = await startServer({ dataDir, saveDir, logDir, difficulty: 1 });
    assert.equal(srv.initResult, 1);
    function enterWorld(ip, account, name) {
        const index = srv.connect(ip);
        assert.equal(login(srv, index, account), LOGIN_OK);
        characterList(srv, index);
        assert.equal(createCharacter(srv, index, name), 1);
        const from = srv.frames.length;
        assert.equal(srv.sendC1(index, proto.characterSelect(name)), 1);
        assert.equal(srv.find(index, 0xF3, 0x03, from).length, 1, `F3 03 character info for ${name}`);
        return index;
    }
    const A = enterWorld('10.0.0.1', 'alice', 'GmAlice');
    const B = enterWorld('10.0.0.2', 'bob', 'BobDK');
    for (let i = 0; i < 30; i++) srv.tick(100); // both reach OBJECT_PLAYING (state timer)
    function command(index, name, message) {
        const from = srv.frames.length;
        assert.equal(srv.sendC1(index, proto.chat(name, message)), 1);
        return from;
    }
    const count = (s, re) => (s.match(re) || []).length;

    let from = command(B, 'BobDK', '/hhstart 15');
    assert.doesNotMatch(srv.textFor(B, from) + srv.textFor(A, from), /Happy Hour/, 'a normal player is refused');

    for (const bad of ['/hhstart', '/hhstart abc', '/hhstart -5', '/hhstart 1441']) {
        from = command(A, 'GmAlice', bad);
        assert.match(srv.textFor(A, from), /Usage: \/hhstart/, `${bad} shows the usage`);
        assert.doesNotMatch(srv.textFor(B, from), /Happy Hour/);
    }
    from = command(A, 'GmAlice', '/hhstart 0');
    assert.match(srv.textFor(A, from), /Happy Hour is not running/);

    from = command(A, 'GmAlice', '/hhstart 15');
    for (const index of [A, B]) {
        const got = srv.textFor(index, from);
        assert.equal(count(got, /'Happy Hour' started/g), 1, `${index} sees the start`);
        assert.match(got, /Happy Hour: 15 minute\(s\)/);
    }
    from = command(A, 'GmAlice', '/hhstart 30');
    assert.equal(count(srv.textFor(B, from), /'Happy Hour' started/g), 0, 'a running Happy Hour is not started again');
    assert.match(srv.textFor(B, from), /Happy Hour: 30 minute\(s\)/);

    from = command(A, 'GmAlice', '/hhstart 0');
    assert.match(srv.textFor(A, from), /Happy Hour ends now/);
    // CBonusManager::MainProc runs once per real second (GetTickCount, time()).
    for (let i = 0; i < 3 && !/'Happy Hour' finished/.test(srv.textFor(B, from)); i++) {
        await new Promise((r) => setTimeout(r, 1100));
        for (let k = 0; k < 5; k++) srv.tick(100);
    }
    assert.equal(count(srv.textFor(B, from), /'Happy Hour' finished/g), 1, 'everybody sees the end');
    from = command(A, 'GmAlice', '/hhstart 0');
    assert.match(srv.textFor(A, from), /Happy Hour is not running/);

    srv.disconnect(A);
    srv.disconnect(B);
});

test('/bingostart draws the Golden Archer Bingo now and the winner gets the Kundun boxes (node build)', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-mp-bingo-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'Data');
    const saveDir = path.join(tmp, 'saves');
    const logDir = path.join(tmp, 'logs');
    fs.cpSync(path.join(proto.REPO_DIR, 'src', 'server', 'Data'), dataDir, { recursive: true });
    fs.mkdirSync(saveDir);
    fs.mkdirSync(logDir);
    // alice/GmAlice is a GameMaster (1); bob is not listed.
    fs.writeFileSync(path.join(saveDir, 'GameMaster.txt'),
        '//Account\tName\tLevel\n"alice"\t"GmAlice"\t1\nend\n');
    // The daily 22:45 draw must not run on its own (schedule it in 2000 only),
    // and the Archer comes next to the Lorencia start instead of Tarkan.
    // A new DK starts at 125,125 (SoloDataServer), so bob can talk to it (5 tiles
    // or less) without a teleport, which holds his viewport until a client confirms it.
    const dat = path.join(dataDir, 'Event', 'GoldenArcherBingo.dat');
    let text = fs.readFileSync(dat, 'latin1');
    const daily = /^\*\s+\*\s+\*\s+\*\s+22\s+45\s+0\s*$/m;
    const place = /^8\s+242\s+52\s+1\s*$/m;
    assert.match(text, daily);
    assert.match(text, place);
    text = text.replace(daily, '2000\t1\t1\t*\t22\t45\t0').replace(place, '0\t127\t126\t1');
    fs.writeFileSync(dat, text, 'latin1');
    // bob registered one lucky number (archer_<account>.dat: counts, current
    // number, registered count, then 13 bytes per registered number).
    const lucky = 'ABCD1234EFGH';
    const archer = Buffer.alloc(4 * 2 + 13 + 4 + 13);
    archer.writeInt32LE(1, 8 + 13);
    archer.write(lucky, 8 + 13 + 4, 'latin1');
    fs.writeFileSync(path.join(saveDir, 'archer_bob.dat'), archer);

    const srv = await startServer({ dataDir, saveDir, logDir, difficulty: 1 });
    assert.equal(srv.initResult, 1);
    function enterWorld(ip, account, name) {
        const index = srv.connect(ip);
        assert.equal(login(srv, index, account), LOGIN_OK);
        characterList(srv, index);
        assert.equal(createCharacter(srv, index, name), 1);
        const from = srv.frames.length;
        assert.equal(srv.sendC1(index, proto.characterSelect(name)), 1);
        assert.equal(srv.find(index, 0xF3, 0x03, from).length, 1, `F3 03 character info for ${name}`);
        return index;
    }
    const A = enterWorld('10.0.0.1', 'alice', 'GmAlice');
    const B = enterWorld('10.0.0.2', 'bob', 'BobDK');
    for (let i = 0; i < 30; i++) srv.tick(100); // both reach OBJECT_PLAYING (state timer)
    function command(index, name, message) {
        const from = srv.frames.length;
        assert.equal(srv.sendC1(index, proto.chat(name, message)), 1);
        return from;
    }
    // CGoldenArcherBingo::MainProc runs once per real second (GetTickCount, time()).
    async function waitFor(index, from, re, seconds) {
        for (let i = 0; i < seconds && !re.test(srv.textFor(index, from)); i++) {
            await new Promise((r) => setTimeout(r, 1100));
            for (let k = 0; k < 5; k++) srv.tick(100);
        }
        return srv.textFor(index, from);
    }

    let from = command(B, 'BobDK', '/bingostart');
    assert.doesNotMatch(srv.textFor(B, from), /Bingo draws/, 'a normal player is refused');

    for (const bad of ['/bingostart abc', '/bingostart -1', '/bingostart 61']) {
        from = command(A, 'GmAlice', bad);
        assert.match(srv.textFor(A, from), /Usage: \/bingostart/, `${bad} shows the usage`);
    }

    from = command(A, 'GmAlice', '/bingostart');
    assert.match(srv.textFor(A, from), /The Bingo draws now/);
    for (const index of [A, B]) {
        const got = await waitFor(index, from, /Archer will be at/, 6);
        assert.match(got, /'Golden Archer Bingo' started/, `${index} sees the start`);
        assert.match(got, /\[Golden Archer Bingo\] Archer will be at Lorencia \(127,126\) for 5 minutes/);
    }
    from = command(A, 'GmAlice', '/bingostart');
    assert.match(srv.textFor(A, from), /The Bingo is already running/);

    // bob talks to the Bingo Archer (not the fixed one at 130,127) and gives his number.
    let npc = -1;
    for (const d of srv.framesFor(B, 0).filter((f) => f && f.head === 0x13)) {
        const p = Buffer.from(d.payload);
        for (let i = 0, o = 5; i < p[4]; i++, o += 12) {
            if (p[o + 2] === 236 && p[o + 6] === 127 && p[o + 7] === 126) npc = ((p[o] & 0x7F) << 8) | p[o + 1];
        }
    }
    assert.ok(npc > 0, 'the Bingo Archer is in the viewport');
    from = srv.frames.length;
    assert.equal(srv.sendC1(B, Uint8Array.of(0xC1, 5, 0x30, npc >> 8, npc & 0xFF)), 1);
    const open = srv.framesFor(B, from).filter((d) => d && d.head === 0x94);
    assert.equal(open.length, 1, 'the Bingo Archer window opens');
    assert.equal(Buffer.from(open[0].payload)[3], 2, 'the lucky number exchange');

    from = srv.frames.length;
    const exchange = Buffer.alloc(3 + 13);
    exchange[0] = 0xC1; exchange[1] = exchange.length; exchange[2] = 0x9D;
    exchange.write(lucky, 3, 'latin1');
    assert.equal(srv.sendC1(B, Uint8Array.from(exchange)), 1);
    const result = srv.framesFor(B, from).filter((d) => d && d.head === 0x9D);
    assert.equal(result.length, 1, 'C1 9D answer');
    assert.equal(Buffer.from(result[0].payload)[3], 0, 'the lucky number wins');

    // The prize: one Box of Kundun (14,11 = item 459) of each level, +1 (8) to +5 (12).
    await waitFor(B, from, /'Golden Archer Bingo' finished/, 4);
    for (let i = 0; i < 30; i++) srv.tick(100); // the viewport timer sends the new map items
    const levels = new Set();
    const items = srv.framesFor(B, from).filter((f) => f && f.head === 0x20);
    for (const d of items) {
        const p = Buffer.from(d.payload);
        for (let i = 0, o = 5; i < p[4]; i++, o += 12) {
            const item = p.subarray(o + 4, o + 12);
            if (item[0] === (459 & 0xFF) && (item[3] & 0x80) !== 0) levels.add((item[1] >> 3) & 0x0F);
        }
    }
    assert.deepEqual([...levels].sort((a, b) => a - b), [8, 9, 10, 11, 12],
        `the five Kundun boxes drop; C2 20 frames: ${items.map((d) => Buffer.from(d.payload).toString('hex')).join(' ') || 'none'}`
        + `; heads to B: ${[...new Set(srv.framesFor(B, from).filter(Boolean).map((d) => d.head.toString(16) + (d.sub !== undefined ? ':' + d.sub : '')))].join(',')}`
        + `; log: ${srv.output.filter((l) => /bingo|bag|item|archer|drop/i.test(l)).slice(-15).join(' | ')}`
        + `; files: ${fs.readdirSync(logDir, { recursive: true }).join(',')}`);
    // The five boxes reach the viewport together; the web client misreads every
    // entry of a C2 20 after the first one, so each goes in its own frame.
    assert.ok(items.every((d) => Buffer.from(d.payload)[4] === 1),
        `one ground item per C2 20 frame, counts: ${items.map((d) => Buffer.from(d.payload)[4]).join(',')}`);

    const end = await waitFor(B, from, /'Golden Archer Bingo' finished/, 4);
    assert.match(end, /'Golden Archer Bingo' finished/, 'the draw ends once its winner is paid');
    // Once the clean-up is done (one more second), a GM can start the next draw.
    let again = '';
    for (let i = 0; i < 4 && !/The Bingo draws in 2 minute\(s\)/.test(again); i++) {
        if (i > 0) await waitFor(A, srv.frames.length, /(?!)/, 1);
        again = srv.textFor(A, command(A, 'GmAlice', '/bingostart 2'));
    }
    assert.match(again, /The Bingo draws in 2 minute\(s\)/, 'it can start again');

    srv.disconnect(A);
    srv.disconnect(B);
});

// C1 FB: the page's Command window (web/app.js section 4c) asks for a trade,
// a party, a guild or a guild war with the player right-clicked.
function commandWindow(action, index, name) {
    const pkt = new Uint8Array(16);
    pkt[0] = 0xC1; pkt[1] = 16; pkt[2] = 0xFB; pkt[3] = action;
    pkt[4] = (index >> 8) & 0xFF; pkt[5] = index & 0xFF;
    Buffer.from(name, 'latin1').copy(Buffer.from(pkt.buffer), 6);
    return pkt;
}

test('the Command window asks the right-clicked player for a trade, party, guild or war (node build)', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-mp-cmdwin-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const saveDir = path.join(tmp, 'saves');
    const logDir = path.join(tmp, 'logs');
    fs.mkdirSync(saveDir);
    fs.mkdirSync(logDir);
    const srv = await startServer({ dataDir: path.join(proto.REPO_DIR, 'src', 'server', 'Data'), saveDir, logDir, difficulty: 1 });
    assert.equal(srv.initResult, 1);
    function enterWorld(ip, account, name) {
        const index = srv.connect(ip);
        assert.equal(login(srv, index, account), LOGIN_OK);
        characterList(srv, index);
        assert.equal(createCharacter(srv, index, name), 1);
        const from = srv.frames.length;
        assert.equal(srv.sendC1(index, proto.characterSelect(name)), 1);
        assert.equal(srv.find(index, 0xF3, 0x03, from).length, 1, `F3 03 character info for ${name}`);
        return index;
    }
    // Two new Dark Knights: both start at Lorencia 125,125.
    const A = enterWorld('10.0.0.1', 'alice', 'Trader');
    const B = enterWorld('10.0.0.2', 'bob', 'Buyer');
    for (let i = 0; i < 30; i++) srv.tick(100); // both reach OBJECT_PLAYING (state timer)
    const send = (action, index, name) => {
        const from = srv.frames.length;
        assert.equal(srv.sendC1(A, commandWindow(action, index, name)), 1);
        return from;
    };

    // A name that does not match the index, or yourself: nothing is asked.
    for (const [index, name] of [[B, 'Someone'], [A, 'Trader'], [9999, 'Buyer']]) {
        const from = send(0, index, name);
        assert.match(srv.textFor(A, from), /That player is no longer here/);
        assert.deepEqual(srv.framesFor(B, from), [], 'the other player gets nothing');
    }

    // Party: Buyer gets the C1 40 request with Trader's index, and declines.
    let from = send(1, B, 'Buyer');
    const party = srv.find(B, 0x40, A >> 8, from);
    assert.equal(party.length, 1, 'C1 40 party request');
    assert.equal((party[0].payload[3] << 8) | party[0].payload[4], A);
    from = srv.frames.length;
    assert.equal(srv.sendC3(B, Uint8Array.of(0xC1, 6, 0x41, 0, (A >> 8) & 0xFF, A & 0xFF)), 1);
    // CParty::CGPartyRequestResultRecv answers the one who refused; the trade
    // below works only if the refusal freed both players.
    assert.deepEqual(srv.framesFor(B, from).filter((d) => d && d.head === 0x41).map((d) => d.payload[3]), [1],
        'the refusal went through (C1 41 result 1)');

    // Trade: Buyer gets the request (0x36, Trader's name).
    from = send(0, B, 'Buyer');
    const trade = srv.framesFor(B, from).filter((d) => d && d.head === 0x36);
    assert.equal(trade.length, 1, 'trade request');
    assert.match(Buffer.from(trade[0].payload).toString('latin1'), /Trader/);
    const decline = new Uint8Array(20); // PMSG_TRADE_RESPONSE_RECV, response 0
    decline[0] = 0xC1; decline[1] = 20; decline[2] = 0x37;
    assert.equal(srv.sendC1(B, decline), 1);

    // Guild: Buyer is no guild master (result 4); war: Buyer is in no guild.
    from = send(2, B, 'Buyer');
    const guild = srv.framesFor(A, from).filter((d) => d && d.head === 0x51);
    assert.deepEqual(guild.map((d) => d.payload[3]), [4], 'guild result 4: not a guild master');
    from = send(3, B, 'Buyer');
    assert.match(srv.textFor(A, from), /Buyer is not in a guild/);
    assert.deepEqual(srv.framesFor(B, from), []);

    srv.disconnect(A);
    srv.disconnect(B);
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
