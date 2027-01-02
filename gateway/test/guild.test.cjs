'use strict';
// Guilds on the node build (gateway/dist): the in-process DataServer
// (src/server/Solo/SoloDataServer.cpp, head 0x07) keeps them in
// saves/guilds.dat. Create with a level 100 character, a second one joins,
// both get their guild back after a restart, leave, disband, and a deleted
// character drops out of its guild.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const proto = require('./lib/mu-protocol.cjs');
const { startServer } = require('./lib/server-harness.cjs');

const DB_CLASS_DK = 16;
const LOGIN_OK = 1;

// guilds.dat: { magic, NextNumber, count } then one packed record per guild:
// Number(4) Name[9] Mark[32] Notice[60] Score(4) count(1) Members[40]{ Name[11] status(1) }.
const GUILD_RECORD = 4 + 9 + 32 + 60 + 4 + 1 + 40 * 12;

const cstr = (buf, off, len) => {
    const s = buf.toString('latin1', off, off + len);
    const z = s.indexOf('\0');
    return z < 0 ? s : s.slice(0, z);
};

function readGuilds(saveDir) {
    const file = path.join(saveDir, 'guilds.dat');
    if (!fs.existsSync(file)) return null;
    const buf = fs.readFileSync(file);
    assert.equal(buf.readUInt32LE(0), 0x31444C47, 'guilds.dat magic');
    const count = buf.readUInt32LE(8);
    assert.equal(buf.length, 12 + count * GUILD_RECORD, 'guilds.dat size');
    const guilds = [];
    for (let i = 0; i < count; i++) {
        const o = 12 + i * GUILD_RECORD;
        const n = buf[o + 109];
        const members = [];
        for (let m = 0; m < n; m++) {
            const mo = o + 110 + m * 12;
            members.push({ name: cstr(buf, mo, 11), status: buf[mo + 11] });
        }
        guilds.push({
            number: buf.readUInt32LE(o),
            name: cstr(buf, o + 4, 9),
            mark: buf.subarray(o + 13, o + 45),
            notice: cstr(buf, o + 45, 60),
            members,
        });
    }
    return { next: buf.readUInt32LE(4), guilds };
}

function writeName(pkt, offset, text, max) {
    for (let i = 0; i < Math.min(text.length, max); i++) pkt[offset + i] = text.charCodeAt(i);
}

const MARK = Uint8Array.from({ length: 32 }, (_, i) => (i * 37 + 5) & 0xFF);

function guildCreatePacket(name) { // C1:55 GuildName[8] Mark[32]
    const pkt = new Uint8Array(43);
    pkt[0] = 0xC1; pkt[1] = pkt.length; pkt[2] = 0x55;
    writeName(pkt, 3, name, 8);
    pkt.set(MARK, 11);
    return pkt;
}

function guildDeletePacket(name) { // C1:53 name[10] PersonalCode[10]
    const pkt = new Uint8Array(23);
    pkt[0] = 0xC1; pkt[1] = pkt.length; pkt[2] = 0x53;
    writeName(pkt, 3, name, 10);
    return pkt;
}

function heads(srv, index, head, from) {
    return srv.framesFor(index, from).filter((d) => d && d.head === head);
}

// One C1 frame with `head`: its result byte (payload[3]).
function result(srv, index, head, from) {
    const r = heads(srv, index, head, from);
    assert.equal(r.length, 1, `expected one 0x${head.toString(16)} for ${index}, got ${r.length}`);
    return r[0].payload[3];
}

// Guild names in the C1:5C viewport creates sent to `index`.
function viewportGuilds(srv, index, from) {
    return heads(srv, index, 0x5C, from).map((d) => cstr(Buffer.from(d.payload), 5, 8));
}

// C2:52 guild list: members { name, number (server or 0xFF), connected }.
function guildList(srv, index) {
    const from = srv.frames.length;
    assert.equal(srv.sendC1(index, Uint8Array.of(0xC1, 3, 0x52)), 1);
    const lists = heads(srv, index, 0x52, from);
    assert.equal(lists.length, 1, 'expected one guild list');
    const p = Buffer.from(lists[0].payload);
    const members = [];
    for (let i = 0; i < p[5]; i++) {
        const o = 16 + i * 12;
        members.push({ name: cstr(p, o, 10), number: p[o + 10], connected: p[o + 11] });
    }
    return { result: p[4], members };
}

function ticks(srv, n) {
    for (let i = 0; i < n; i++) srv.tick(100);
}

function login(srv, ip, account) {
    const index = srv.connect(ip);
    assert.equal(srv.bind(index, account), 1, `bind ${account}`);
    const from = srv.frames.length;
    assert.equal(srv.sendC3(index, proto.loginPacket('solo', 'solo')), 1);
    const r = srv.find(index, 0xF1, 0x01, from);
    assert.equal(r.length, 1);
    assert.equal(r[0].payload[4], LOGIN_OK, `${account} logs in`);
    assert.equal(srv.sendC1(index, proto.characterListRequest()), 1);
    return index;
}

function selectCharacter(srv, index, name) {
    const from = srv.frames.length;
    assert.equal(srv.sendC1(index, proto.characterSelect(name)), 1);
    assert.equal(srv.find(index, 0xF3, 0x03, from).length, 1, `F3 03 character info for ${name}`);
    return from;
}

function deleteCharacter(srv, index, name) {
    const pkt = new Uint8Array(24); // C1 F3 02: name[10] + 10-byte code
    pkt[0] = 0xC1; pkt[1] = pkt.length; pkt[2] = 0xF3; pkt[3] = 0x02;
    writeName(pkt, 4, name, 10);
    const from = srv.frames.length;
    assert.equal(srv.sendC1(index, pkt), 1);
    const r = srv.find(index, 0xF3, 0x02, from);
    assert.equal(r.length, 1, 'expected one F3 02 delete result');
    return r[0].payload[4];
}

// The member asks the master (C1:50 with the master's index), the master says
// yes (C1:51 result 1 with the member's index); returns the member's answer.
function join(srv, master, member) {
    let from = srv.frames.length;
    assert.equal(srv.sendC1(member, Uint8Array.of(0xC1, 5, 0x50, master >> 8, master & 0xFF)), 1);
    const asked = heads(srv, master, 0x50, from);
    assert.equal(asked.length, 1, 'the master gets the join request');
    assert.equal((asked[0].payload[3] << 8) | asked[0].payload[4], member);
    from = srv.frames.length;
    assert.equal(srv.sendC1(master, Uint8Array.of(0xC1, 6, 0x51, 1, member >> 8, member & 0xFF)), 1);
    return { result: result(srv, member, 0x51, from), from };
}

test('guilds: create, join, restart, leave, disband, character delete (node build)', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-guild-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'Data');
    const saveDir = path.join(tmp, 'saves');
    const logDir = path.join(tmp, 'logs');
    fs.cpSync(path.join(proto.REPO_DIR, 'src', 'server', 'Data'), dataDir, { recursive: true });
    fs.mkdirSync(saveDir);
    fs.mkdirSync(logDir);
    // alice/Master1 may use /setlevel; bob/Member1 is a normal player.
    fs.writeFileSync(path.join(saveDir, 'GameMaster.txt'), '//Account\tName\tLevel\n"alice"\t"Master1"\t2\nend\n');
    const common = fs.readFileSync(path.join(dataDir, 'GameServerInfo - Common.dat'), 'latin1');
    assert.match(common, /^GuildCreateSwitch=1\s*$/m);
    assert.match(common, /^GuildCreateMinLevel=100\s*$/m);

    const srv = await startServer({ dataDir, saveDir, logDir, difficulty: 1 });
    assert.equal(srv.initResult, 1);
    const A = login(srv, '10.0.0.1', 'alice');
    const B = login(srv, '10.0.0.2', 'bob');
    for (const [index, name] of [[A, 'Master1'], [B, 'Member1']]) {
        const from = srv.frames.length;
        assert.equal(srv.sendC1(index, proto.characterCreate(name, DB_CLASS_DK)), 1);
        assert.equal(srv.find(index, 0xF3, 0x01, from)[0].payload[4], 1, `${name} created`);
        selectCharacter(srv, index, name);
    }
    ticks(srv, 25);
    const command = (message) => {
        const from = srv.frames.length;
        assert.equal(srv.sendC1(A, proto.chat('Master1', message)), 1);
        return srv.textFor(A, from);
    };

    await t.test('below level 100 no guild is created', () => {
        const from = srv.frames.length;
        assert.equal(srv.sendC1(A, Uint8Array.of(0xC1, 4, 0x54, 1)), 1);
        assert.equal(heads(srv, A, 0x55, from).length, 0, 'no creation window at level 1');
        assert.equal(srv.sendC1(A, guildCreatePacket('Early')), 1);
        assert.equal(heads(srv, A, 0x56, from).length, 0, 'a create packet without the level is ignored');
        assert.equal(readGuilds(saveDir), null);
    });

    await t.test('a level 100 character creates a guild', () => {
        assert.match(command('/setlevel 100'), /now level 100/);
        assert.match(command('/setlevel 10 Member1'), /level 10/);
        const from = srv.frames.length;
        assert.equal(srv.sendC1(A, Uint8Array.of(0xC1, 4, 0x54, 1)), 1);
        assert.equal(heads(srv, A, 0x55, from).length, 1, 'the server opens the creation window');
        const saves = srv.saves;
        assert.equal(srv.sendC1(A, guildCreatePacket('Knights')), 1);
        assert.equal(result(srv, A, 0x56, from), 1, 'create result: success');
        assert.ok(viewportGuilds(srv, A, from).includes('Knights'), 'the guild mark is drawn');
        assert.ok(srv.saves > saves, 'the host is told to persist');

        const stored = readGuilds(saveDir);
        assert.equal(stored.guilds.length, 1);
        const g = stored.guilds[0];
        assert.equal(g.name, 'Knights');
        assert.ok(g.number >= 1);
        assert.deepEqual([...g.mark], [...MARK]);
        assert.deepEqual(g.members, [{ name: 'Master1', status: 128 }]);

        assert.deepEqual(guildList(srv, A).members.map((m) => m.name), ['Master1']);
    });

    await t.test('the same name cannot be taken twice', () => {
        // Member1 is level 10: raise it for this check only.
        assert.match(command('/setlevel 100 Member1'), /level 100/);
        const from = srv.frames.length;
        assert.equal(srv.sendC1(B, guildCreatePacket('knights')), 1);
        assert.equal(result(srv, B, 0x56, from), 0, 'name taken (case-insensitive)');
        assert.equal(readGuilds(saveDir).guilds.length, 1);
        assert.match(command('/setlevel 10 Member1'), /level 10/);
    });

    await t.test('a second character joins', () => {
        const r = join(srv, A, B);
        assert.equal(r.result, 1, 'join result: success');
        assert.ok(viewportGuilds(srv, B, r.from).includes('Knights'));
        assert.deepEqual(readGuilds(saveDir).guilds[0].members, [
            { name: 'Master1', status: 128 },
            { name: 'Member1', status: 0 },
        ]);
        const list = guildList(srv, B);
        assert.equal(list.result, 1);
        assert.deepEqual(list.members.map((m) => m.name), ['Master1', 'Member1']);
        assert.deepEqual(list.members.map((m) => m.number), [0, 0], 'both in game on server 0');
    });

    await t.test('guild chat and notice reach the members', () => {
        let from = srv.frames.length;
        assert.equal(srv.sendC1(B, proto.chat('Member1', '@hello guild')), 1);
        assert.ok(srv.textFor(A, from).includes('hello guild'), 'the master reads the guild chat');
        from = srv.frames.length;
        assert.equal(srv.sendC1(A, proto.chat('Master1', '@>Meet at Lorencia')), 1);
        assert.ok(srv.textFor(B, from).includes('Meet at Lorencia'), 'the member gets the notice');
        assert.equal(readGuilds(saveDir).guilds[0].notice, 'Meet at Lorencia');
    });

    assert.equal(srv.M._SoloServer_SaveAll(), 2, "both characters flushed");

    await t.test('after a restart both characters get their guild back', async (st) => {
        const srv2 = await startServer({ dataDir, saveDir, logDir, difficulty: 1 });
        assert.equal(srv2.initResult, 1);
        const A2 = login(srv2, '10.0.0.1', 'alice');
        const B2 = login(srv2, '10.0.0.2', 'bob');
        let from = selectCharacter(srv2, A2, 'Master1');
        assert.ok(viewportGuilds(srv2, A2, from).includes('Knights'), 'the master is in the guild again');
        from = selectCharacter(srv2, B2, 'Member1');
        assert.ok(viewportGuilds(srv2, B2, from).includes('Knights'), 'the member is in the guild again');
        assert.ok(srv2.textFor(B2, from).includes('Meet at Lorencia'), 'the stored notice is shown');
        ticks(srv2, 25);

        let list = guildList(srv2, A2);
        assert.deepEqual(list.members.map((m) => [m.name, m.number]), [['Master1', 0], ['Member1', 0]]);

        await st.test('leave', () => {
            const f = srv2.frames.length;
            assert.equal(srv2.sendC1(B2, guildDeletePacket('Member1')), 1);
            assert.equal(result(srv2, B2, 0x53, f), 1, 'leave result: success');
            assert.equal(heads(srv2, B2, 0x5D, f).length >= 1, true, 'the mark is removed');
            assert.deepEqual(readGuilds(saveDir).guilds[0].members.map((m) => m.name), ['Master1']);
            assert.deepEqual(guildList(srv2, A2).members.map((m) => m.name), ['Master1']);
        });

        await st.test('the master disbands; the members in game lose the guild', () => {
            assert.equal(join(srv2, A2, B2).result, 1);
            const f = srv2.frames.length;
            assert.equal(srv2.sendC1(A2, guildDeletePacket('Master1')), 1);
            assert.equal(result(srv2, A2, 0x53, f), 1, 'disband result: success');
            assert.equal(result(srv2, B2, 0x53, f), 4, 'the member is told the guild is gone');
            assert.deepEqual(readGuilds(saveDir).guilds, []);
            assert.equal(guildList(srv2, B2).members.length, 0);
        });

        await st.test('a deleted member leaves the guild, a deleted master disbands it', () => {
            const f = srv2.frames.length;
            assert.equal(srv2.sendC1(A2, guildCreatePacket('Second')), 1);
            assert.equal(result(srv2, A2, 0x56, f), 1);
            assert.equal(join(srv2, A2, B2).result, 1);
            const number = readGuilds(saveDir).guilds[0].number;
            assert.ok(number > 1, 'guild numbers are not reused');

            srv2.disconnect(B2);
            ticks(srv2, 10);
            list = guildList(srv2, A2);
            assert.deepEqual(list.members.map((m) => [m.name, m.number]), [['Master1', 0], ['Member1', 0xFF]], 'offline member');

            const B3 = login(srv2, '10.0.0.3', 'bob');
            assert.equal(deleteCharacter(srv2, B3, 'Member1'), 1);
            assert.deepEqual(readGuilds(saveDir).guilds[0].members.map((m) => m.name), ['Master1']);
            assert.deepEqual(guildList(srv2, A2).members.map((m) => m.name), ['Master1']);

            srv2.disconnect(A2);
            ticks(srv2, 10);
            const A3 = login(srv2, '10.0.0.4', 'alice');
            assert.equal(deleteCharacter(srv2, A3, 'Master1'), 1);
            assert.deepEqual(readGuilds(saveDir).guilds, []);
            assert.ok(readGuilds(saveDir).next > number);
        });
    });
});
