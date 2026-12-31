'use strict';
// The Golden invasion keeps its monsters (KeepMonsters=1 in
// Event/InvasionManager.dat): they outlive the invasion until somebody kills
// them or the next Golden invasion starts, and a killed one does not come back.
// Runs on the node build (gateway/dist) with a copy of Data: the Golden
// invasion lasts 1 minute, starts twice (in 8 s and in 150 s) and puts five
// Golden Goblins next to the player. CInvasionManager::MainProc and the monster
// regen run on real time, so this takes about two and a half minutes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const proto = require('./lib/mu-protocol.cjs');
const { startServer } = require('./lib/server-harness.cjs');

const DB_CLASS_DK = 16;
const GOLDEN_GOBLIN = 78;

test('Golden monsters stay after the invasion until killed or the next one (node build)', { timeout: 300000 }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-golden-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'Data');
    const saveDir = path.join(tmp, 'saves');
    const logDir = path.join(tmp, 'logs');
    fs.cpSync(path.join(proto.REPO_DIR, 'src', 'server', 'Data'), dataDir, { recursive: true });
    fs.mkdirSync(saveDir);
    fs.mkdirSync(logDir);
    fs.writeFileSync(path.join(saveDir, 'GameMaster.txt'), '//Account\tName\tLevel\n"alice"\t"AdminA"\t2\nend\n');

    // Two Golden invasions of 1 minute (the server reads local time, like Date).
    const at = (ms) => { const d = new Date(Date.now() + ms); return `2\t*\t*\t*\t*\t${d.getHours()}\t${d.getMinutes()}\t${d.getSeconds()}`; };
    const first = Date.now() + 8000;
    const second = Date.now() + 150000;
    const inv = path.join(dataDir, 'Event', 'InvasionManager.dat');
    let text = fs.readFileSync(inv, 'latin1');
    const schedule = /^2\t\*\t\*\t\*\t\*\t\d+\t\d+\t\d+\r?\n/gm;
    assert.equal(text.match(schedule)?.length, 12, 'the Golden invasion starts every 2 hours');
    let added = false;
    text = text.replace(schedule, () => (added ? '' : (added = true, `${at(first - Date.now())}\n${at(second - Date.now())}\n`)));
    const row = /^(2\t19\t\t21\t\t\*\t\t20\t\t)10(\t\t5\t\t18\t\t3\t\t"Golden"\t\t1)\s*$/m;
    assert.match(text, row, 'Golden: 10 minutes, KeepMonsters 1');
    text = text.replace(row, (m, a, b) => `${a}1${b}`);
    fs.writeFileSync(inv, text, 'latin1');
    // The Lorencia Golden Goblins spawn around the player at 180,100 instead of
    // the whole map...
    const msb = path.join(dataDir, 'Monster', 'MonsterSetBase.txt');
    const goblins = /^78\t0\t30\t10\t10\t240\t240\t-1\t15\t0/m;
    text = fs.readFileSync(msb, 'latin1');
    assert.match(text, goblins);
    fs.writeFileSync(msb, text.replace(goblins, '78\t0\t30\t179\t99\t181\t101\t-1\t5\t0'), 'latin1');
    // ...and do not wander (MvRange 0): one walking out of view would look
    // like one the server deleted.
    const monsters = path.join(dataDir, 'Monster', 'Monster.txt');
    const goblin = /^(78\t1\t"Golden Goblin"(?:\t+\d+){9}\t+)3(\t)/m;
    text = fs.readFileSync(monsters, 'latin1');
    assert.match(text, goblin, 'Golden Goblin: MvRange 3');
    fs.writeFileSync(monsters, text.replace(goblin, (m, a, b) => `${a}0${b}`), 'latin1');

    const srv = await startServer({ dataDir, saveDir, logDir, difficulty: 1 });
    assert.equal(srv.initResult, 1);
    const A = srv.connect('10.0.0.1');
    srv.bind(A, 'alice');
    srv.sendC3(A, proto.loginPacket('solo', 'solo'));
    srv.sendC1(A, proto.characterListRequest());
    srv.sendC1(A, proto.characterCreate('AdminA', DB_CLASS_DK));
    srv.sendC1(A, proto.characterSelect('AdminA'));
    for (let i = 0; i < 30; i++) srv.tick(100);
    const command = (message) => {
        const from = srv.frames.length;
        srv.sendC1(A, proto.chat('AdminA', message));
        for (let i = 0; i < 3; i++) srv.tick(100);
        return srv.textFor(A, from);
    };
    assert.match(command('/setlevel 400'), /now level 400/);
    command('/setstats 30000 30000 30000 30000');
    command('/gmove AdminA 0 180 100');
    srv.sendC1(A, Uint8Array.of(0xC1, 4, 0xF3, 0x12)); // the client confirms the teleport
    for (let i = 0; i < 20; i++) srv.tick(100);

    const sleepTicks = async (seconds) => {
        for (let s = 0; s < seconds; s++) {
            await new Promise((r) => setTimeout(r, 1000));
            for (let i = 0; i < 10; i++) srv.tick(100);
        }
    };
    const until = async (ms) => { while (Date.now() < ms) await sleepTicks(1); };
    // Golden Goblins that came into view (C2 13: index[2], class at +2), and
    // indices that left it (C1 14), in frames from `from` on.
    const created = (from) => {
        const out = [];
        for (const d of srv.framesFor(A, from).filter((f) => f && f.head === 0x13)) {
            const p = Buffer.from(d.payload);
            for (let i = 0, o = 5; i < p[4]; i++, o += 12) {
                if (p[o + 2] === GOLDEN_GOBLIN) out.push(((p[o] & 0x7F) << 8) | p[o + 1]);
            }
        }
        return out;
    };
    const destroyed = (from) => {
        const out = new Set();
        for (const d of srv.framesFor(A, from).filter((f) => f && f.head === 0x14)) {
            const p = Buffer.from(d.payload);
            for (let i = 0; i < p[3]; i++) out.add(((p[4 + i * 2] & 0x7F) << 8) | p[5 + i * 2]);
        }
        return out;
    };

    // First invasion: the goblins come.
    const start1 = srv.frames.length;
    await until(first + 3000);
    const golden = [...new Set(created(start1))];
    assert.ok(golden.length >= 2, `Golden Goblins next to the player: ${golden}`);
    assert.match(srv.textFor(A, start1), /'Golden' started/);

    // One is killed: it does not come back. The attacks go 150 ms apart in
    // real time (the server drops the ones faster than the attack speed) and
    // take turns over the goblins, in case one stands out of reach.
    const killFrom = srv.frames.length;
    const deadOnes = () => golden.filter((g) => srv.framesFor(A, killFrom)
        .some((d) => d && d.head === 0x17 && (((d.payload[3] & 0x7F) << 8) | d.payload[4]) === g));
    for (let k = 0, end = Date.now() + 45000; deadOnes().length === 0 && Date.now() < end; k++) {
        const g = golden[k % golden.length];
        srv.sendC1(A, Uint8Array.of(0xC1, 7, 0x15, g >> 8, g & 0xFF, 120, 0));
        await new Promise((r) => setTimeout(r, 150));
        srv.tick(100);
    }
    const dead = deadOnes();
    assert.ok(dead.length > 0, 'a Golden Goblin dies');
    const victim = dead[0];
    const afterDeath = srv.frames.length;

    // The invasion ends (1 minute): the others stay.
    await until(first + 66000);
    assert.match(srv.textFor(A, start1), /'Golden' finished/);
    const survivors = golden.filter((g) => !dead.includes(g));
    // The dead one is deleted once its regen time (the invasion length) is over.
    await until(second - 5000);
    assert.ok(destroyed(killFrom).has(victim), 'the dead Golden Goblin is removed');
    const gone = destroyed(start1);
    assert.deepEqual(survivors.filter((i) => gone.has(i)), [], 'the Golden Goblins outlive the invasion');
    assert.ok(!created(afterDeath).includes(victim), 'the dead Golden Goblin does not come back');

    // The next invasion takes the leftovers and brings new goblins.
    const start2 = srv.frames.length;
    await until(second + 4000);
    const cleared = destroyed(start2);
    assert.deepEqual(survivors.filter((i) => !cleared.has(i)), [], 'the next Golden invasion removes the leftovers');
    assert.ok(new Set(created(start2)).size >= 2, 'and brings new Golden Goblins');
});
