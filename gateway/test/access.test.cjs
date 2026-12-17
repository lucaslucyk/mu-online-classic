'use strict';
// Cloudflare Access mode: JWT verification (lib/access.cjs) and the
// email -> game account store (lib/identity.cjs).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    AccessVerifier, accessConfigFromEnv, parseTeamDomain, tokenFrom, normalizeEmail,
} = require('../lib/access.cjs');
const { IdentityStore, emailSha256 } = require('../lib/identity.cjs');
const { TEAM_DOMAIN, AUD, makeKey, signToken, startJwks } = require('./lib/access-fixture.cjs');

const keyA = makeKey('kid-a');
const keyB = makeKey('kid-b');
const stranger = makeKey('kid-a'); // same kid, different key: a forged token

async function setup(t, opts = {}) {
    const jwks = await startJwks([keyA]);
    t.after(() => jwks.close());
    const v = new AccessVerifier({ teamDomain: TEAM_DOMAIN, aud: AUD, certsUrl: jwks.url, ...opts });
    return { jwks, v };
}

const rejectsWith = (p, status, message) => assert.rejects(p, (e) => {
    assert.equal(e.status, status, e.message);
    if (message) assert.match(e.message, message);
    return true;
});

test('config: both variables or none, https team domain host only', () => {
    assert.equal(accessConfigFromEnv({}), null);
    assert.equal(accessConfigFromEnv({ MU_ACCESS_TEAM_DOMAIN: '', MU_ACCESS_AUD: '' }), null);
    assert.throws(() => accessConfigFromEnv({ MU_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN }), /needs both/);
    assert.throws(() => accessConfigFromEnv({ MU_ACCESS_AUD: AUD }), /needs both/);
    assert.throws(() => accessConfigFromEnv({ MU_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, MU_ACCESS_AUD: 'short' }), /MU_ACCESS_AUD/);
    const cfg = accessConfigFromEnv({ MU_ACCESS_TEAM_DOMAIN: `https://${TEAM_DOMAIN}/`, MU_ACCESS_AUD: AUD.toUpperCase() });
    assert.deepEqual(cfg, { teamDomain: TEAM_DOMAIN, aud: AUD, certsUrl: `https://${TEAM_DOMAIN}/cdn-cgi/access/certs` });
    assert.equal(parseTeamDomain(TEAM_DOMAIN), TEAM_DOMAIN);
    for (const bad of ['http://x.cloudflareaccess.com', 'https://x.example/path', 'https://u:p@x.example', 'https://x.example:8443',
        'https://x.example?q', 'https://x.example#f', 'ftp://x.example', 'x y', 'https://']) {
        assert.throws(() => parseTeamDomain(bad), /MU_ACCESS_TEAM_DOMAIN/, bad);
    }
    assert.throws(() => accessConfigFromEnv({ MU_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, MU_ACCESS_AUD: AUD, MU_ACCESS_CERTS_URL: 'http://evil.example/certs' }), /loopback/);
});

test('a valid token gives the lowercased email', async (t) => {
    const { v } = await setup(t);
    const r = await v.verify(signToken(keyA, { email: 'Player@Example.COM' }));
    assert.equal(r.email, 'player@example.com');
    assert.equal(r.claims.iss, `https://${TEAM_DOMAIN}`);
    // aud as a plain string, and among other audiences.
    assert.equal((await v.verify(signToken(keyA, { aud: AUD }))).email, 'player@example.com');
    assert.equal((await v.verify(signToken(keyA, { aud: ['other', AUD] }))).email, 'player@example.com');
});

test('wrong aud, wrong iss, expired, not yet valid, no email are refused', async (t) => {
    const { v } = await setup(t);
    const now = Math.floor(Date.now() / 1000);
    await rejectsWith(v.verify(signToken(keyA, { aud: ['cd'.repeat(32)] })), 403, /audience/);
    await rejectsWith(v.verify(signToken(keyA, { aud: null })), 403, /audience/);
    await rejectsWith(v.verify(signToken(keyA, { iss: 'https://evil.cloudflareaccess.com' })), 403, /issuer/);
    await rejectsWith(v.verify(signToken(keyA, { iss: TEAM_DOMAIN })), 403, /issuer/);
    await rejectsWith(v.verify(signToken(keyA, { exp: now - 120 })), 403, /expired/);
    await rejectsWith(v.verify(signToken(keyA, { exp: null })), 403, /expired/);
    await rejectsWith(v.verify(signToken(keyA, { nbf: now + 600 })), 403, /not valid yet/);
    await rejectsWith(v.verify(signToken(keyA, { email: null })), 403, /email/);
    await rejectsWith(v.verify(signToken(keyA, { email: 'not-an-email' })), 403, /email/);
    await rejectsWith(v.verify(signToken(keyA, { type: 'org' })), 403, /application token/);
    // Small clock skew is tolerated.
    assert.ok(await v.verify(signToken(keyA, { exp: now - 10, nbf: now + 10 })));
});

test('bad signatures and malformed tokens are refused', async (t) => {
    const { v } = await setup(t);
    await rejectsWith(v.verify(signToken(stranger)), 403, /signature/);
    const good = signToken(keyA);
    const [h, , s] = good.split('.');
    const tampered = `${h}.${Buffer.from(JSON.stringify({ aud: [AUD], email: 'admin@example.com', exp: 9e9, iss: `https://${TEAM_DOMAIN}` })).toString('base64url')}.${s}`;
    await rejectsWith(v.verify(tampered), 403, /signature/);
    await rejectsWith(v.verify(signToken(keyA, {}, { alg: 'HS256' })), 403, /algorithm/);
    await rejectsWith(v.verify(signToken(keyA, {}, { alg: 'none' })), 403, /algorithm/);
    await rejectsWith(v.verify(`${h}.${good.split('.')[1]}.`), 403, /malformed/);
    await rejectsWith(v.verify('a.b'), 403, /malformed/);
    await rejectsWith(v.verify('x'.repeat(20000)), 403);
    await rejectsWith(v.verify(''), 401);
    await rejectsWith(v.verify(null), 401);
});

test('unknown kid: refetch the keys (rate limited), then accept a rotated key', async (t) => {
    const { jwks, v } = await setup(t, { minRefetchMs: 60000 });
    await v.verify(signToken(keyA));
    assert.equal(jwks.hits, 1);
    await v.verify(signToken(keyA));
    assert.equal(jwks.hits, 1, 'keys are cached');

    // Rotation: the new key appears at the endpoint, but the last fetch was just now.
    jwks.keys = [keyB, keyA];
    await rejectsWith(v.verify(signToken(keyB)), 403, /unknown signing key/);
    assert.equal(jwks.hits, 1, 'no refetch inside minRefetchMs');
    v.lastAttempt -= 60000;
    assert.equal((await v.verify(signToken(keyB))).email, 'player@example.com');
    assert.equal(jwks.hits, 2, 'one refetch for the unknown kid');
    // Unknown kids in a burst cause at most one more fetch.
    v.lastAttempt -= 60000;
    await Promise.all(Array.from({ length: 10 }, () => rejectsWith(v.verify(signToken(makeKeyOnce())), 403)));
    assert.equal(jwks.hits, 3);
});

let extraKey = null;
function makeKeyOnce() {
    if (!extraKey) extraKey = makeKey('kid-unknown');
    return extraKey;
}

test('fail closed: no keys -> 503; stale keys are refreshed; too old keys -> 503', async (t) => {
    const { jwks, v } = await setup(t, { minRefetchMs: 0, refreshMs: 1000, maxKeyAgeMs: 5000 });
    jwks.fail = true;
    await rejectsWith(v.verify(signToken(keyA)), 503);
    jwks.fail = false;
    assert.ok(await v.verify(signToken(keyA)));

    // Past refreshMs: answered with the cached keys, refreshed in the background.
    const hits = jwks.hits;
    v.fetchedAt -= 2000;
    assert.ok(await v.verify(signToken(keyA)));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(jwks.hits, hits + 1);

    // The endpoint fails and the keys get too old: nothing is accepted.
    jwks.fail = true;
    v.fetchedAt -= 10000;
    await rejectsWith(v.verify(signToken(keyA)), 503);
});

test('token from the header (preferred) or the CF_Authorization cookie', async (t) => {
    const { v } = await setup(t);
    const good = signToken(keyA);
    const bad = signToken(stranger);
    assert.equal(tokenFrom({ headers: { 'cf-access-jwt-assertion': good } }), good);
    assert.equal(tokenFrom({ headers: { cookie: `a=1; CF_Authorization=${good}; b=2` } }), good);
    assert.equal(tokenFrom({ headers: {} }), null);
    assert.ok(await v.verifyRequest({ headers: { cookie: `CF_Authorization=${good}` } }));
    assert.ok(await v.verifyRequest({ headers: { 'cf-access-jwt-assertion': good, cookie: `CF_Authorization=${bad}` } }));
    // The header wins: a bad header is not rescued by a good cookie.
    await rejectsWith(v.verifyRequest({ headers: { 'cf-access-jwt-assertion': bad, cookie: `CF_Authorization=${good}` } }), 403);
    await rejectsWith(v.verifyRequest({ headers: {} }), 401);
});

test('identity store: claim, uniqueness, existing accounts, --link-identity', async (t) => {
    const saveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-identity-'));
    t.after(() => fs.rmSync(saveDir, { recursive: true, force: true }));
    const ids = new IdentityStore(saveDir);
    ids.init();
    fs.writeFileSync(path.join(saveDir, 'account_Oldie.dat'), 'x');     // existing game data (any case)
    fs.mkdirSync(path.join(saveDir, 'auth'));
    fs.writeFileSync(path.join(saveDir, 'auth', 'pwuser.json'), '{}');  // existing password account

    assert.equal(normalizeEmail('  A@B.C '), 'a@b.c');
    assert.equal(await ids.accountFor('a@example.com'), null);
    assert.deepEqual(await ids.claim('A@Example.com', 'Alice'), { ok: true, account: 'alice' });
    assert.equal(await ids.accountFor('a@example.com'), 'alice');
    assert.equal(await ids.accountFor('A@EXAMPLE.COM'), 'alice');
    const rec = JSON.parse(fs.readFileSync(path.join(saveDir, 'identities', `email-${emailSha256('a@example.com')}.json`), 'utf8'));
    assert.equal(rec.account, 'alice');
    assert.equal(rec.email, 'a@example.com');

    assert.deepEqual(await ids.claim('a@example.com', 'second'), { ok: false, code: 'linked' }, 'one account per email');
    assert.deepEqual(await ids.claim('b@example.com', 'ALICE'), { ok: false, code: 'taken' }, 'one email per account');
    assert.deepEqual(await ids.claim('b@example.com', 'oldie'), { ok: false, code: 'taken' }, 'existing game data is not claimable');
    assert.deepEqual(await ids.claim('b@example.com', 'pwuser'), { ok: false, code: 'taken' }, 'password accounts are not claimable');
    assert.deepEqual(await ids.claim('b@example.com', '../x'), { ok: false, code: 'invalid' });
    assert.deepEqual(await ids.claim('nope', 'bob'), { ok: false, code: 'invalid' });

    // Parallel claims of one new name: exactly one wins.
    const res = await Promise.all(Array.from({ length: 8 }, (_, i) => ids.claim(`p${i}@example.com`, 'race')));
    assert.equal(res.filter((r) => r.ok).length, 1, JSON.stringify(res));
    // Parallel claims by one email: exactly one account.
    const mine = await Promise.all(Array.from({ length: 8 }, (_, i) => ids.claim('solo@example.com', `name${i}`)));
    assert.equal(mine.filter((r) => r.ok).length, 1, JSON.stringify(mine));
    assert.equal(fs.readdirSync(path.join(saveDir, 'identities')).filter((f) => /^account-name\d\.json$/.test(f)).length, 1, 'losers left no claim');
    assert.deepEqual(fs.readdirSync(path.join(saveDir, 'identities')).filter((f) => f.endsWith('.tmp')), []);

    // Admin link: existing accounts are fine; a claimed account is refused.
    assert.deepEqual(await ids.link('Owner@Example.com', 'Oldie'), { account: 'oldie', previous: null });
    assert.equal(await ids.accountFor('owner@example.com'), 'oldie');
    await assert.rejects(ids.link('b@example.com', 'oldie'), /already linked to another email/);
    await assert.rejects(ids.link('b@example.com', 'alice'), /already linked to another email/);
    await assert.rejects(ids.link('not an email', 'x'), /not an email/);
    await assert.rejects(ids.link('b@example.com', 'bad name'), /1-10 characters/);
    assert.deepEqual(await ids.link('owner@example.com', 'oldie'), { account: 'oldie', previous: null }, 'idempotent');
    // Moving an email to another account frees its old claim.
    assert.deepEqual(await ids.link('owner@example.com', 'pwuser'), { account: 'pwuser', previous: 'oldie' });
    assert.equal(await ids.accountFor('owner@example.com'), 'pwuser');
    assert.ok(!fs.existsSync(path.join(saveDir, 'identities', 'account-oldie.json')));
    assert.deepEqual(await ids.claim('c@example.com', 'oldie'), { ok: false, code: 'taken' }, 'still protected by its game data');
});

test('emails: only ASCII A-Z is lowercased (U+212A KELVIN SIGN stays distinct from k)', async (t) => {
    assert.equal(normalizeEmail('Kim@Example.COM'), 'kim@example.com');
    assert.equal(normalizeEmail('\u212Aim@example.com'), '\u212Aim@example.com');
    assert.notEqual(normalizeEmail('\u212Aim@example.com'), normalizeEmail('kim@example.com'));
    assert.equal(normalizeEmail('\u0130@example.com'), '\u0130@example.com', 'no Unicode case folding at all');

    const saveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-identity-'));
    t.after(() => fs.rmSync(saveDir, { recursive: true, force: true }));
    const ids = new IdentityStore(saveDir);
    ids.init();
    assert.deepEqual(await ids.claim('kim@example.com', 'kim'), { ok: true, account: 'kim' });
    assert.equal(await ids.accountFor('\u212Aim@example.com'), null, 'the Kelvin-sign address is another identity');
    assert.equal(await ids.accountFor('KIM@example.com'), 'kim');
});

test('identity store: GameMaster.txt account names are not claimable', async (t) => {
    const saveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-identity-'));
    t.after(() => fs.rmSync(saveDir, { recursive: true, force: true }));
    const ids = new IdentityStore(saveDir);
    ids.init();
    fs.writeFileSync(path.join(saveDir, 'GameMaster.txt'), [
        '//Account\tCharacter\tLevel',
        '"admin"\t\t"Hero1"\t\t2',
        '"Boss"\t"Hero2"\t1// trailing comment',
        '"two"\t"A"\t2 "three"\t"B"\t1',
        'bare\t"C"\t2',
        '// "commented"\t"D"\t2',
        'end',
        '"after"\t"E"\t2',
        '',
    ].join('\r\n'));
    assert.deepEqual([...await ids.gameMasterAccounts()].sort(), ['admin', 'bare', 'boss', 'three', 'two']);
    for (const name of ['admin', 'Boss', 'two', 'three', 'bare']) {
        assert.deepEqual(await ids.claim(`${name}@example.com`, name), { ok: false, code: 'taken' }, name);
    }
    assert.deepEqual(await ids.claim('x@example.com', 'commented'), { ok: true, account: 'commented' });
    assert.deepEqual(await ids.claim('y@example.com', 'after'), { ok: true, account: 'after' }, 'entries after end are ignored');
    assert.deepEqual(await ids.claim('z@example.com', 'hero1'), { ok: true, account: 'hero1' }, 'character names are not accounts');
    // The operator can still link a GM account to an email.
    assert.deepEqual(await ids.link('gm@example.com', 'admin'), { account: 'admin', previous: null });
    assert.equal(await ids.accountFor('gm@example.com'), 'admin');
});

test('identity store: --link-identity claims exclusively, keeps its own claim, recovers orphans', async (t) => {
    const saveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-identity-'));
    t.after(() => fs.rmSync(saveDir, { recursive: true, force: true }));
    const ids = new IdentityStore(saveDir);
    ids.init();
    const idDir = path.join(saveDir, 'identities');
    const claimOf = (a) => JSON.parse(fs.readFileSync(path.join(idDir, `account-${a}.json`), 'utf8'));

    // A new name: the claim is created (exclusively) with the email's hash.
    assert.deepEqual(await ids.link('a@example.com', 'alpha'), { account: 'alpha', previous: null });
    const first = claimOf('alpha');
    assert.equal(first.emailSha256, emailSha256('a@example.com'));
    // The same email again: the claim is kept as is.
    await ids.link('a@example.com', 'alpha');
    assert.deepEqual(claimOf('alpha'), first);

    // An orphan claim (an interrupted claim: no email file) of another email is replaced.
    fs.writeFileSync(path.join(idDir, 'account-orphan.json'), JSON.stringify({ emailSha256: emailSha256('lost@example.com'), created: 'x' }));
    assert.deepEqual(await ids.claim('b@example.com', 'orphan'), { ok: false, code: 'taken' }, 'players cannot take it');
    assert.deepEqual(await ids.link('b@example.com', 'orphan'), { account: 'orphan', previous: null });
    assert.equal(claimOf('orphan').emailSha256, emailSha256('b@example.com'));
    assert.equal(await ids.accountFor('b@example.com'), 'orphan');

    // A claim whose email file links that email elsewhere is an orphan too; so is an unreadable one.
    fs.writeFileSync(path.join(idDir, 'account-stale.json'), JSON.stringify({ emailSha256: emailSha256('a@example.com'), created: 'x' }));
    fs.writeFileSync(path.join(idDir, 'account-junk.json'), '{not json');
    assert.deepEqual(await ids.link('c@example.com', 'stale'), { account: 'stale', previous: null });
    assert.deepEqual(await ids.link('d@example.com', 'junk'), { account: 'junk', previous: null });
    assert.equal(await ids.accountFor('a@example.com'), 'alpha', 'the other email is untouched');

    // A claim backed by its email file is never replaced.
    await assert.rejects(ids.link('e@example.com', 'alpha'), /already linked to another email/);
    assert.equal(claimOf('alpha').emailSha256, emailSha256('a@example.com'));

    // claim() never removes a claim that is no longer its own.
    fs.writeFileSync(path.join(idDir, 'account-mine.json'), JSON.stringify({ emailSha256: emailSha256('f@example.com'), created: 'x' }));
    await ids.dropClaim('mine', emailSha256('g@example.com'));
    assert.ok(fs.existsSync(path.join(idDir, 'account-mine.json')));
    assert.deepEqual(fs.readdirSync(idDir).filter((f) => f.endsWith('.tmp')), []);
});
