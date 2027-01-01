'use strict';
// What each Box of Kundun (+1 to +5, EventItemBag files 008 to 012) gives.
// One item per box, picked at random from section 4 of the file. The boxes go
// by item level (the Level column of Item/Item.txt): each one takes the
// equipment after the previous box's, with no overlap, and every droppable
// weapon, shield and armor piece is in exactly one of them. An armor set goes
// whole into the box of its armor's level. Left out: items that do not drop
// (Drop 0: Chaos weapons, Great Dragon set, Knight Blades), arrows and bolts,
// and the Archangel weapons (Blood Castle rewards).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const DATA = path.join(__dirname, '..', '..', 'src', 'server', 'Data');

function lines(file) {
    return fs.readFileSync(path.join(DATA, file), 'latin1').split(/\r?\n/);
}

// Item.txt sections 0 to 11 (weapons, shields, armor): "s i" -> {name, level, drop}.
function equipment() {
    const out = new Map();
    let section = null;
    for (const raw of lines('Item/Item.txt')) {
        const l = raw.replace(/\/\/.*$/, '').trim();
        if (l === '') continue;
        if (section === null && /^\d+$/.test(l)) { section = Number(l); continue; }
        if (l === 'end') { section = null; continue; }
        if (section === null || section > 11) continue;
        const m = /^([\d\s]+)"([^"]+)"\s+(\d+)/.exec(l);
        const pre = m[1].trim().split(/\s+/).map(Number);
        out.set(`${section} ${pre[0]}`, { name: m[2], level: Number(m[3]), drop: pre[7] });
    }
    return out;
}

// Section 4 of a Box of Kundun file: [{key: "s i", comment}].
function boxItems(plus) {
    const file = fs.readdirSync(path.join(DATA, 'EventItemBag')).find((f) => f.endsWith(`Box of Kundun ${plus}.txt`));
    assert.ok(file, `Box of Kundun ${plus} file`);
    const out = [];
    let section = null;
    for (const raw of lines(path.join('EventItemBag', file))) {
        const [code, comment = ''] = raw.split('//');
        const t = code.trim().split(/\s+/).filter(Boolean);
        if (t.length === 0) continue;
        if (t.length === 1 && /^\d+$/.test(t[0])) { section = Number(t[0]); continue; }
        if (t[0] === 'end') { section = null; continue; }
        if (section === 4) out.push({ key: `${Number(t[0])} ${Number(t[1])}`, comment: comment.trim(), row: t.map(Number) });
    }
    return out;
}

const isArmor = (key) => { const s = Number(key.split(' ')[0]); return s >= 7 && s <= 11; };
const setOf = (key) => Number(key.split(' ')[1]);

test('every droppable weapon, shield and armor piece is in exactly one Box of Kundun', () => {
    const items = equipment();
    const where = new Map();
    for (let plus = 1; plus <= 5; plus++) {
        for (const { key, comment, row } of boxItems(plus)) {
            const item = items.get(key);
            assert.ok(item, `Box +${plus}: item ${key} exists in Item.txt`);
            assert.equal(comment, item.name, `Box +${plus}: the comment of ${key} names the item`);
            assert.ok(item.drop === 1 && !item.name.includes('Archangel'), `Box +${plus}: ${item.name} is droppable and no Archangel weapon`);
            // Level +0, skill, luck and +4 half the time, 1 to 3 excellent options.
            assert.deepEqual(row.slice(2), [0, 0, 3, 5, 7, 13, 15], `Box +${plus}: ${item.name} options`);
            assert.ok(!where.has(key), `${item.name} is in Box +${where.get(key)} and +${plus}`);
            where.set(key, plus);
        }
    }
    for (const [key, item] of items) {
        if (item.drop !== 1 || item.level === 0 || item.name.includes('Archangel')) continue;
        assert.ok(where.has(key), `${item.name} (level ${item.level}) is in a Box of Kundun`);
    }
});

test('the Boxes of Kundun go up by item level, with armor sets whole', () => {
    const items = equipment();
    const setBox = new Map(); // armor set index -> box
    const range = (list) => [Math.min(...list), Math.max(...list)];
    let lastWeapon = -1;
    let lastArmor = -1;
    for (let plus = 1; plus <= 5; plus++) {
        const weapons = [];
        const armors = []; // level of each set's armor
        for (const { key } of boxItems(plus)) {
            const item = items.get(key);
            if (!isArmor(key)) { weapons.push(item.level); continue; }
            const set = setOf(key);
            assert.ok(!setBox.has(set) || setBox.get(set) === plus, `${item.name} goes with the rest of its set, in Box +${setBox.get(set)}`);
            setBox.set(set, plus);
            const armor = items.get(`8 ${set}`);
            if (armor) armors.push(armor.level);
        }
        const [wMin, wMax] = range(weapons);
        const [aMin, aMax] = range(armors);
        assert.ok(wMin > lastWeapon, `Box +${plus} weapons start (level ${wMin}) above the previous box (${lastWeapon})`);
        assert.ok(aMin > lastArmor, `Box +${plus} sets start (armor level ${aMin}) above the previous box (${lastArmor})`);
        lastWeapon = wMax;
        lastArmor = aMax;
    }
    // The +1 box is the starting gear only.
    const first = boxItems(1).map(({ key }) => items.get(key).name);
    for (const name of ['Pad Armor', 'Vine Armor', 'Leather Armor', 'Short Sword', 'Short Bow', 'Skull Staff']) assert.ok(first.includes(name), `${name} in Box +1`);
    for (const name of ['Divine Staff of Archangel', 'Staff of Destruction', 'Staff of Resurrection']) assert.ok(!first.includes(name), `${name} not in Box +1`);
});
