'use strict';
// Mana Shield (src/server/Data/GameServerInfo - Skill.dat, read by
// CSkillManager::SkillManaShield): the damage it takes off every hit is
// ConstA + Agility / ConstB + Energy / ConstC percent of the caster, capped at
// ManaShieldMaxRate. The divisors are large so that it keeps growing with the
// stats almost up to their maximum, under a cap that is far from immortal.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', '..', 'src', 'server', 'Data', 'GameServerInfo - Skill.dat');

function settings() {
    const out = {};
    for (const l of fs.readFileSync(FILE, 'latin1').split(/\r?\n/)) {
        const m = /^(\w+)=(-?\d+)/.exec(l.trim());
        if (m) out[m[1]] = Number(m[2]);
    }
    return out;
}

test('Mana Shield grows with Agility and Energy up to a 66% cap', () => {
    const s = settings();
    const shield = (agi, ene) => Math.min(
        s.ManaShieldConstA + Math.trunc(agi / s.ManaShieldConstB) + Math.trunc(ene / s.ManaShieldConstC),
        s.ManaShieldMaxRate);
    assert.equal(s.ManaShieldMaxRate, 66);
    assert.equal(shield(0, 0), 10);
    assert.equal(shield(10000, 10000), 35);
    assert.equal(shield(20000, 32767), 66);
    assert.equal(shield(32767, 32767), 66);
    assert.ok(shield(20000, 0) < 66, 'Agility alone does not reach the cap at 20k');
    for (const c of ['DW', 'DK', 'FE', 'MG']) assert.equal(s[`ManaShieldRate${c}`], 100, `full shield on a ${c}`);
});
