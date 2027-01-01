'use strict';
// The Golden invasion (index 2 of src/server/Data/Event/InvasionManager.dat):
// where each golden monster spawns and which Box of Kundun it drops.
// CInvasionManager::SetState_START takes ONE random map from each group's list
// and spawns the group's monsters from the MonsterSetBase.txt type-3 rows of
// that map (no row, no monster), so every group lists a single map.
// CItemBagManager::DropItemByMonsterClass matches the monster class of an
// EventItemBagManager.txt line; the line number is the EventItemBag file number.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const DATA = path.join(__dirname, '..', '..', 'src', 'server', 'Data');
const GOLDEN_INVASION = 2;
const BOX_OF_KUNDUN = '14 11'; // levels 8 to 12 are +1 to +5

// [class, name, maps, Box of Kundun +N or 0 for none, how many per map]
const GOLDENS = [
    [43, 'Golden Budge Dragon', [0, 3], 1, 2],
    [78, 'Golden Goblin', [0, 3], 1, 2],
    [53, 'Golden Titan', [2], 2, 2],
    [54, 'Golden Soldier', [2], 0, 15],
    [79, 'Golden Derkon', [0, 2], 3, 1],
    [80, 'Golden Lizard King', [7], 4, 2],
    [81, 'Golden Vepar', [7], 0, 15],
    [82, 'Golden Tantalos', [8], 5, 2],
    [83, 'Golden Wheel', [8], 0, 15],
];

function lines(file) {
    return fs.readFileSync(path.join(DATA, file), 'latin1').split(/\r?\n/)
        .map((l) => l.replace(/\/\/.*$/, '').trim());
}

// Numbered sections ("<n>" ... "end") of a data file: Map(section, rows of tokens).
function sections(file) {
    const out = new Map();
    let current = null;
    for (const l of lines(file)) {
        if (l === '') continue;
        if (current === null && /^\d+$/.test(l)) { current = Number(l); if (!out.has(current)) out.set(current, []); continue; }
        if (l === 'end') { current = null; continue; }
        if (current !== null) out.get(current).push(l.split(/\s+/));
    }
    return out;
}

const num = (t) => (t === '*' ? -1 : Number(t));
// "14,011" or "14 11" item tokens to "14 11".
const item = (a, b) => (a.includes(',') ? a.split(',').map(Number).join(' ') : `${Number(a)} ${Number(b)}`);

test('every golden monster spawns in each of its maps on every Golden invasion', () => {
    const inv = sections('Event/InvasionManager.dat');
    const mapsOf = new Map(); // group -> maps
    for (const [index, group, map] of inv.get(2)) {
        if (num(index) !== GOLDEN_INVASION) continue;
        if (!mapsOf.has(num(group))) mapsOf.set(num(group), []);
        mapsOf.get(num(group)).push(num(map));
    }
    const spawns = [];
    for (const [index, group, cls] of inv.get(3)) {
        if (num(index) !== GOLDEN_INVASION) continue;
        const maps = mapsOf.get(num(group)) || [];
        assert.equal(maps.length, 1, `group ${group} (class ${cls}) lists one map, or it spawns in a random one only`);
        spawns.push(`${num(cls)}@${maps[0]}`);
    }
    const expected = GOLDENS.flatMap(([cls, , maps]) => maps.map((m) => `${cls}@${m}`));
    assert.deepEqual(spawns.sort(), expected.sort());

    // Type-3 (invasion) rows: Mob Map Radius X Y X2 Y2 Dir Count Value.
    const count = new Map(); // class@map -> monsters
    for (const r of sections('Monster/MonsterSetBase.txt').get(3)) {
        const key = `${num(r[0])}@${num(r[1])}`;
        count.set(key, (count.get(key) || 0) + num(r[8]));
    }
    for (const [cls, name, maps, , per] of GOLDENS) {
        for (const map of maps) assert.equal(count.get(`${cls}@${map}`), per, `${per} ${name} in map ${map}`);
    }
});

test('only the Golden Budge Dragon, Goblin, Titan, Derkon, Lizard King and Tantalos drop a Box of Kundun', () => {
    const bags = fs.readdirSync(path.join(DATA, 'EventItemBag'));
    const manager = [];
    for (const l of lines('EventItemBagManager.txt')) {
        if (l === '') continue;
        if (l === 'end') break;
        manager.push(l.split(/\s+/));
    }
    for (const [cls, name, , plus] of GOLDENS) {
        const at = manager.findIndex((r) => num(r[2]) === cls);
        if (plus === 0) {
            assert.equal(at, -1, `${name} has no item bag, it drops like any monster`);
            continue;
        }
        assert.ok(at >= 0, `${name} has an item bag`);
        const file = bags.find((f) => parseInt(f, 10) === at);
        assert.ok(file, `EventItemBag file ${at} for ${name}`);
        const s = sections(path.join('EventItemBag', file));
        const drops = [
            ...(s.get(1) || []).map((r) => [item(r[0], r[1]), r[0].includes(',') ? num(r[1]) : num(r[2])]),
            ...[...s.keys()].filter((k) => k >= 4).flatMap((k) => s.get(k)).map((r) => [item(r[0], r[1]), num(r[2])]),
        ];
        assert.deepEqual(drops, [[BOX_OF_KUNDUN, 7 + plus]], `${name} drops one Box of Kundun +${plus}`);
    }
});
