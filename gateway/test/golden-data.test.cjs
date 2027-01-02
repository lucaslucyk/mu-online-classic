'use strict';
// The Golden invasion (index 2 of src/server/Data/Event/InvasionManager.dat):
// where each golden monster spawns and which Box of Kundun it drops.
// CInvasionManager::SetState_START takes ONE random entry (map and Value) from
// each group's list and spawns every monster of the group from the
// MonsterSetBase.txt type-3 rows of that map and Value (no row, no monster).
// CItemBagManager::DropItemByMonsterClass matches the monster class of an
// EventItemBagManager.txt line; the line number is the EventItemBag file number.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const DATA = path.join(__dirname, '..', '..', 'src', 'server', 'Data');
const GOLDEN_INVASION = 2;
const BOX_OF_KUNDUN = '14 11'; // levels 8 to 12 are +1 to +5

// [class, name, maps, Box of Kundun +N or 0 for none, how many per map and invasion]
const GOLDENS = [
    [43, 'Golden Budge Dragon', [0, 3], 1, 3],
    [78, 'Golden Goblin', [0, 3], 1, 3],
    [53, 'Golden Titan', [2], 2, 3],
    [54, 'Golden Soldier', [2], 0, 9],
    [79, 'Golden Derkon', [0, 2], 3, 1],
    [80, 'Golden Lizard King', [7], 4, 3],
    [81, 'Golden Vepar', [7], 0, 9],
    [82, 'Golden Tantalos', [8], 5, 3],
    [83, 'Golden Wheel', [8], 0, 9],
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

// Box of Kundun goldens with companions: [box dropper, companion, map].
const CLUSTERS = [[53, 54, 2], [80, 81, 7], [82, 83, 8]];

test('every golden monster spawns in each of its maps on every Golden invasion', () => {
    const inv = sections('Event/InvasionManager.dat');
    const spots = new Map(); // group -> [{map, value}]
    for (const [index, group, map, value] of inv.get(2)) {
        if (num(index) !== GOLDEN_INVASION) continue;
        if (!spots.has(num(group))) spots.set(num(group), []);
        spots.get(num(group)).push({ map: num(map), value: num(value) });
    }
    const classes = new Map(); // group -> [class]
    for (const [index, group, cls] of inv.get(3)) {
        if (num(index) !== GOLDEN_INVASION) continue;
        if (!classes.has(num(group))) classes.set(num(group), []);
        classes.get(num(group)).push(num(cls));
    }
    // Type-3 (invasion) rows: Mob Map Radius X Y X2 Y2 Dir Count Value.
    const msb = sections('Monster/MonsterSetBase.txt').get(3).map((r) => r.map(num));
    const rows = (cls, map, value) => msb.filter((r) => r[0] === cls && r[1] === map && r[9] === value);

    const perInvasion = new Map(); // "class@map" -> monsters on every invasion
    const add = (cls, map, n) => perInvasion.set(`${cls}@${map}`, (perInvasion.get(`${cls}@${map}`) || 0) + n);
    for (const [group, list] of classes) {
        const where = spots.get(group) || [];
        assert.ok(where.length > 0, `group ${group} has a spawn map`);
        const cluster = CLUSTERS.find(([boss]) => list.includes(boss));
        if (!cluster) {
            // One monster, one map, anywhere in it.
            assert.equal(list.length, 1, `group ${group} has one monster`);
            assert.equal(where.length, 1, `group ${group} (class ${list[0]}) lists one map, or it spawns in a random one only`);
            const n = rows(list[0], where[0].map, where[0].value).reduce((a, r) => a + r[8], 0);
            add(list[0], where[0].map, n);
            continue;
        }
        const [boss, companion, map] = cluster;
        assert.deepEqual(list.sort(), [boss, companion].sort(), `group ${group}: the Box dropper ${boss} and its companion ${companion}`);
        assert.equal(where.length, 4, `group ${group} has four spots`);
        for (const { map: m, value } of where) {
            assert.equal(m, map, `group ${group} spawns in map ${map}`);
            const [b] = rows(boss, m, value);
            const [c] = rows(companion, m, value);
            assert.ok(b && c, `spot ${value} of map ${m} has rows for ${boss} and ${companion}`);
            assert.equal(b[8], 1, `one ${boss} in spot ${value}`);
            assert.equal(c[8], 3, `three ${companion} in spot ${value}`);
            assert.deepEqual(c.slice(2, 7), b.slice(2, 7), `spot ${value} of map ${m}: the companions share the dropper's box`);
            assert.ok(b[2] <= 3 && b[5] - b[3] <= 6 && b[6] - b[4] <= 6, `spot ${value} of map ${m} is a 7x7 box with a short roam`);
            // The whole box is walkable ground out of the safe zone.
            const att = fs.readFileSync(path.join(DATA, 'Terrain', `Terrain${m + 1}.att`)).subarray(3);
            for (let x = b[3]; x <= b[5]; x++) {
                for (let y = b[4]; y <= b[6]; y++) assert.equal(att[y * 256 + x] & (1 | 4 | 8), 0, `map ${m} (${x}, ${y}) is walkable`);
            }
        }
        add(boss, map, 1);
        add(companion, map, 3);
    }
    // No companion without its Box dropper.
    for (const [, companion, map] of CLUSTERS) {
        assert.equal(msb.filter((r) => r[0] === companion && r[1] === map && r[9] === 0).length, 0, `no ${companion} spread over map ${map}`);
    }
    for (const [cls, name, maps, , per] of GOLDENS) {
        for (const map of maps) assert.equal(perInvasion.get(`${cls}@${map}`), per, `${per} ${name} in map ${map} per invasion`);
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
