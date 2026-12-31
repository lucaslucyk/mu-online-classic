'use strict';
// Event rewards in src/server/Data: Blood Castle and Devil Square zen and
// jewels, the Golden Archer Rena exchange and the Jewel of Creation price.
// An advanced section (2) with a row but no section 3 drop row makes
// CItemBagEx::DropItem drop nothing, which is how the Devil Square winner got
// no item at all, so the jewel bags here must have an empty section 2.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const DATA = path.join(__dirname, '..', '..', 'src', 'server', 'Data');
const JEWELS = ['12 15', '14 13', '14 14', '14 16', '14 22']; // Chaos, Bless, Soul, Life, Creation

const lines = (file) => fs.readFileSync(path.join(DATA, file), 'latin1').split(/\r?\n/)
    .map((l) => l.replace(/\/\/.*$/, '').trim());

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

const item = (a, b) => (a.includes(',') ? a.split(',').map(Number).join(' ') : `${Number(a)} ${Number(b)}`);
const bagFile = (n) => path.join('EventItemBag', fs.readdirSync(path.join(DATA, 'EventItemBag')).find((f) => parseInt(f, 10) === n));

// Section 0: "EventName" DropZen ItemDropRate ItemDropCount ItemDropType Fireworks.
function normalBag(n) {
    const s = sections(bagFile(n));
    const [head] = s.get(0);
    return {
        rate: Number(head[2]),
        count: Number(head[3]),
        items: (s.get(1) || []).map((r) => item(r[0], r[1])),
        advanced: (s.get(2) || []).length,
    };
}

test('Blood Castle zen: winners x200, everybody else x50 of the classic table', () => {
    const rows = sections('Event/BloodCastle.dat').get(3).map((r) => r.map(Number));
    assert.deepEqual(rows, [
        [0, 4000000, 500000], [1, 10000000, 1250000], [2, 20000000, 2500000],
        [3, 30000000, 4000000], [4, 40000000, 5000000], [5, 50000000, 6000000],
    ]);
});

test('Devil Square zen: 1st x200, 2nd to 10th x50 of the classic table', () => {
    const classic = [
        [30000, 25000, 25000, 20000, 20000, 20000, 15000, 15000, 15000, 15000],
        [40000, 35000, 35000, 30000, 30000, 30000, 25000, 25000, 25000, 25000],
        [50000, 45000, 45000, 40000, 40000, 40000, 35000, 35000, 35000, 35000],
        [60000, 55000, 55000, 50000, 50000, 50000, 45000, 45000, 45000, 45000],
    ];
    const rows = sections('Event/DevilSquare.dat').get(3).map((r) => r.map(Number));
    assert.deepEqual(rows, classic.map((r, level) => [level, r[0] * 200, ...r.slice(1).map((v) => v * 50)]));
});

test('Blood Castle and Devil Square winners get random jewels', () => {
    // Bag 17..22 = Blood Castle 1..6, 13..16 = Devil Square 1..4 (EventItemBagManager.txt).
    const expected = [[17, 1], [18, 2], [19, 3], [20, 4], [21, 5], [22, 6], [13, 1], [14, 2], [15, 4], [16, 6]];
    for (const [n, count] of expected) {
        const bag = normalBag(n);
        assert.deepEqual(bag.items, JEWELS, `bag ${n} draws among the five jewels`);
        assert.equal(bag.count, count, `bag ${n} gives ${count} jewel(s)`);
        assert.equal(bag.rate, 100, `bag ${n} always drops`);
        assert.equal(bag.advanced, 0, `bag ${n} has no advanced row, or it drops nothing`);
    }
});

test('Golden Archer: 10 Renas a Chaos, 20 a Bless, 30 two Souls, 40 two Lifes', () => {
    const info = Object.fromEntries(lines('GameServerInfo - Event.dat')
        .map((l) => /^(\w+)=(-?\d+)/.exec(l)).filter(Boolean).map((m) => [m[1], Number(m[2])]));
    const tiers = [[10, '12 15', 1], [20, '14 13', 1], [30, '14 14', 2], [40, '14 16', 2]];
    tiers.forEach(([renas, jewel, count], i) => {
        assert.equal(info[`RenaExchangeRequired${i + 1}`], renas, `exchange ${i + 1} takes ${renas} Renas`);
        const bag = normalBag(32 + i); // 032..035 - Golden Archer Rena 1..4
        assert.deepEqual(bag.items, [jewel], `exchange ${i + 1} gives ${jewel}`);
        assert.equal(bag.count, count, `exchange ${i + 1} gives ${count}`);
    });
});

test('a Jewel of Creation costs 50M at the shop and sells for 30M', () => {
    // Index Level BuyValue SellValue; the server sends the table to the client (F3 E4).
    const row = lines('Item/ItemValue.txt').map((l) => l.split(/\s+/)).find((r) => r[0] === '14,022');
    assert.deepEqual(row.slice(2, 4).map(Number), [50000000, 30000000]);
});
