'use strict';
// NPC shop files of the Classic realms (src/server/Data/Shop, loaded by
// CShopManager::LoadShop through ShopManager.txt): what Lumen (Lorencia) and
// Caren (Devias) sell, and that every item fits the 8x15 shop grid without
// overlapping another one. CShop::InsertItem drops an item that does not fit.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const DATA = path.join(__dirname, '..', '..', 'src', 'server', 'Data');

// Item.txt: "<section>" lines, then rows "Index Slot Skill Width Height ... "Name" ...".
function loadItems() {
    const items = new Map();
    let section = -1;
    for (const line of fs.readFileSync(path.join(DATA, 'Item', 'Item.txt'), 'latin1').split(/\r?\n/)) {
        if (/^\d+\s*$/.test(line)) { section = Number(line); continue; }
        const m = /^(\d+)\s+-?\d+\s+\d+\s+(\d+)\s+(\d+)\s+.*?"([^"]+)"/.exec(line);
        if (m && section >= 0) items.set(`${section} ${m[1]}`, { width: Number(m[2]), height: Number(m[3]), name: m[4] });
    }
    return items;
}

// ShopManager.txt maps the file index (its leading number) to the NPC class.
function shopFile(npcClass) {
    const rows = fs.readFileSync(path.join(DATA, 'ShopManager.txt'), 'latin1').split(/\r?\n/)
        .map((l) => /^(\d+)\s+(\d+)/.exec(l)).filter(Boolean);
    const row = rows.find((m) => Number(m[2]) === npcClass);
    assert.ok(row, `NPC class ${npcClass} has a shop`);
    const file = fs.readdirSync(path.join(DATA, 'Shop')).find((f) => parseInt(f, 10) === Number(row[1]));
    assert.ok(file, `Shop file ${row[1]} exists`);
    return path.join(DATA, 'Shop', file);
}

// Rows: Section Index Level Dur Skill Luck Option ExcOp SlotX SlotY, up to "end".
function loadShop(npcClass, items) {
    const grid = new Array(8 * 15).fill(null);
    const sold = [];
    for (const line of fs.readFileSync(shopFile(npcClass), 'latin1').split(/\r?\n/)) {
        if (/^end\b/.test(line)) break;
        const f = line.replace(/\/\/.*/, '').trim().split(/\s+/).map(Number);
        if (f.length < 10 || f.some(Number.isNaN)) continue;
        const [section, index, level, , , , , , x, y] = f;
        const item = items.get(`${section} ${index}`);
        assert.ok(item, `item ${section} ${index} exists`);
        const label = level ? `${item.name} +${level}` : item.name;
        assert.ok(x + item.width <= 8 && y + item.height <= 15, `${label} fits the shop grid`);
        for (let sy = y; sy < y + item.height; sy++) {
            for (let sx = x; sx < x + item.width; sx++) {
                assert.equal(grid[sy * 8 + sx], null, `${label} overlaps ${grid[sy * 8 + sx]}`);
                grid[sy * 8 + sx] = label;
            }
        }
        sold.push(label);
    }
    return { sold, grid };
}

// Rows of the 8x15 grid that hold at least one item.
const usedRows = (grid) => [...Array(15).keys()].filter((y) => grid.slice(y * 8, y * 8 + 8).some((c) => c !== null));

const items = loadItems();

test('Caren the Barmaid (Devias) sells the pets and the Dragon (DK) and Guardian (Elf) sets', () => {
    const { sold } = loadShop(244, items);
    assert.deepEqual(sold.sort(), [
        'Dragon Armor', 'Dragon Boots', 'Dragon Gloves', 'Dragon Helm', 'Dragon Pants',
        'Guardian Angel', 'Guardian Armor', 'Guardian Boots', 'Guardian Gloves', 'Guardian Helm', 'Guardian Pants',
        'Horn of Dinorant', 'Horn of Uniria', 'Imp',
    ]);
});

test('Lumen the Barmaid (Lorencia) sells no event boxes, medals, Blood Castle or Devil Square tickets', () => {
    const { sold, grid } = loadShop(255, items);
    // 14 11: Box of Luck (+0), Star of Sacred Birth (+1), Heart of Love (+3), Silver Medal (+5),
    // Gold Medal (+6), Box of Heaven (+7). 13 18: Cloak of Invisibility. 14 19: Devil's Invitation.
    for (const name of sold) assert.doesNotMatch(name, /^(Box of Luck|Cloak of Invisibility|Devil's Invitation)\b/);
    for (const keep of ['Large Healing Potion', 'Jewel of Bless', "Devil's Eye +1", "Devil's Key +4", 'Blood Bone +6', 'Scroll of Archangel +1']) {
        assert.ok(sold.includes(keep), `${keep} is still sold`);
    }
    assert.deepEqual(usedRows(grid), [0, 1, 2, 3, 4, 5, 6, 7], 'packed from the top, no empty rows in between');
});
