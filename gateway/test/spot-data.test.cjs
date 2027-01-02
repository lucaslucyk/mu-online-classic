'use strict';
// Monster spots (src/server/Data/Monster/MonsterSetBase.txt section 1: Mob Map
// Radio X Y X2 Y2 Dir Count). A monster wanders at most Radio tiles from where
// it spawned (gObjMonsterMoveCheck, MONSTER_SET_BASE_INFO::Dis); chasing a
// player is not limited. Every spot box up to 40x40 keeps its monsters within
// 2 tiles, so they stay packed for the DK and Elf area skills; the fields that
// cover a whole part of a map keep their wide roam.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', '..', 'src', 'server', 'Data', 'Monster', 'MonsterSetBase.txt');

function spots() {
    const out = [];
    let section = null;
    for (const raw of fs.readFileSync(FILE, 'latin1').split(/\r?\n/)) {
        const [code, comment = ''] = raw.split('//');
        const t = code.trim().split(/\s+/).filter(Boolean);
        if (t.length === 0) continue;
        if (section === null && t.length === 1 && /^\d+$/.test(t[0])) { section = Number(t[0]); continue; }
        if (t[0] === 'end') { section = null; continue; }
        if (section === 1 && t.length >= 9) out.push({ row: t.map(Number), name: comment.trim() });
    }
    return out;
}

test('monsters of every spot up to 40x40 roam 2 tiles at most', () => {
    let packed = 0;
    for (const { row: [, map, radio, x, y, x2, y2], name } of spots()) {
        const w = Math.abs(x2 - x) + 1;
        const h = Math.abs(y2 - y) + 1;
        if (w > 40 || h > 40) continue;
        assert.ok(radio <= 2, `${name} in map ${map} (${x},${y})-(${x2},${y2}) roams ${radio} tiles`);
        packed++;
    }
    assert.ok(packed > 150, `${packed} packed spots`);
});

test('the Lorencia, Lost Tower 7, Tarkan and Icarus spots are packed', () => {
    const all = spots().map(({ row }) => row);
    const has = (cls, map, x, y) => all.some((r) => r[0] === cls && r[1] === map && r[3] === x && r[4] === y && r[2] <= 2);
    assert.ok(has(3, 0, 183, 105), 'Lorencia Spider spot');
    assert.ok(has(7, 0, 14, 46), 'Lorencia Giant spot');
    assert.ok(has(35, 4, 21, 185), 'Lost Tower 7 Death Gorgon spot');
    assert.ok(has(60, 8, 65, 90), 'Tarkan Blood Wolf spot');
    assert.ok(has(77, 10, 35, 226), 'Icarus Phoenix of Darkness spot');
});
