'use strict';
// Unit tests for gateway accounts, sessions and rate limits (gateway/lib/auth.cjs).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const auth = require('../lib/auth.cjs');

test('account names use the GameServer whitelist and are lowercased', () => {
    assert.equal(auth.canonicalAccount('Alice_01'), 'alice_01');
    assert.equal(auth.canonicalAccount('a'), 'a');
    assert.equal(auth.canonicalAccount('abcdefghij'), 'abcdefghij');
    for (const bad of ['', 'abcdefghijk', '../x', 'a/b', 'a b', 'ñandu', 'a.b', 'a\0', ' alice', 123, null, undefined, ['alice']]) {
        assert.equal(auth.canonicalAccount(bad), null, `rejects ${JSON.stringify(bad)}`);
    }
});

test('password length limits', () => {
    assert.equal(auth.validPassword('12345'), false);
    assert.equal(auth.validPassword('123456'), true);
    assert.equal(auth.validPassword('x'.repeat(128)), true);
    assert.equal(auth.validPassword('x'.repeat(129)), false);
    assert.equal(auth.validPassword('é'.repeat(65)), false, 'limit counts UTF-8 bytes');
    assert.equal(auth.validPassword(12345678), false);
});

test('scrypt hashes use a random salt and verify in constant time', async () => {
    const a = await auth.hashPassword('correct horse');
    const b = await auth.hashPassword('correct horse');
    assert.equal(a.algo, 'scrypt');
    assert.notEqual(a.salt, b.salt);
    assert.notEqual(a.hash, b.hash);
    assert.equal(await auth.verifyPassword('correct horse', a), true);
    assert.equal(await auth.verifyPassword('correct horsf', a), false);
    assert.equal(await auth.verifyPassword('correct horse', { ...a, N: 1 << 30 }), false, 'absurd cost is refused');
    assert.equal(await auth.verifyPassword('correct horse', { ...a, hash: '' }), false);
    assert.equal(await auth.verifyPassword('correct horse', null), false);
    assert.equal(await auth.verifyDummy('anything'), false);
});

test('account store creates atomically and never overwrites', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-auth-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new auth.AccountStore(path.join(dir, 'auth'));
    store.init();
    assert.equal(await store.get('alice'), null);
    const results = await Promise.all([store.create('alice', 'first-pw'), store.create('alice', 'second-pw')]);
    assert.deepEqual(results.sort(), [false, true], 'exactly one concurrent create wins');
    const rec = await store.get('alice');
    const ok1 = await auth.verifyPassword('first-pw', rec);
    const ok2 = await auth.verifyPassword('second-pw', rec);
    assert.ok(ok1 !== ok2, 'the stored password is one of them');
    assert.equal(await store.create('alice', 'third-pw'), false);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'auth')), ['alice.json'], 'no temp files left');
    assert.throws(() => store.file('../evil'));
    assert.throws(() => store.file('Alice'), 'only canonical names map to files');
});

test('rate limiter blocks after the limit and resets after the window', () => {
    const rl = new auth.RateLimiter({ limit: 3, windowMs: 1000 });
    const t0 = 1_000_000;
    assert.equal(rl.retryAfter('ip', t0), 0);
    rl.hit('ip', t0); rl.hit('ip', t0 + 1);
    assert.equal(rl.retryAfter('ip', t0 + 2), 0);
    rl.hit('ip', t0 + 2);
    assert.ok(rl.retryAfter('ip', t0 + 3) > 0, 'blocked at the limit');
    assert.equal(rl.retryAfter('other', t0 + 3), 0, 'keys are independent');
    assert.equal(rl.retryAfter('ip', t0 + 1001), 0, 'window expired');
    rl.hit('ip', t0 + 1001);
    assert.equal(rl.retryAfter('ip', t0 + 1002), 0, 'counter restarted');
    rl.hit('acc', t0); rl.hit('acc', t0); rl.hit('acc', t0);
    rl.reset('acc');
    assert.equal(rl.retryAfter('acc', t0), 0);
});

test('rate limiter memory is bounded: a full table evicts the oldest unblocked key', () => {
    const rl = new auth.RateLimiter({ limit: 3, windowMs: 1000, maxKeys: 100 });
    rl.hit('victim', 0); rl.hit('victim', 0); rl.hit('victim', 0);
    for (let i = 0; i < 1000; i++) rl.hit(`k${i}`, 1);
    assert.equal(rl.entries.size, 100);
    assert.ok(rl.retryAfter('victim', 2) > 0, 'a flood of new keys does not evict (reset) a blocked counter');
    assert.ok(!rl.entries.has('k0') && rl.entries.has('k999'), 'the oldest unblocked keys went first');
    assert.equal(rl.retryAfter('fresh', 2), 0, 'a fresh key is not kept out by a flood of cheap keys');
    assert.equal(rl.hit('fresh', 2), true);
    rl.hit('fresh', 2); rl.hit('fresh', 2);
    assert.ok(rl.retryAfter('fresh', 3) > 0, 'and is counted normally');
    assert.equal(rl.entries.size, 100);
});

test('rate limiter fails closed only when every key is blocked', () => {
    const rl = new auth.RateLimiter({ limit: 2, windowMs: 1000, maxKeys: 10 });
    for (let i = 0; i < 10; i++) { rl.hit(`b${i}`, 0); rl.hit(`b${i}`, 0); }
    assert.ok(rl.retryAfter('fresh', 1) > 0, 'a new key is refused while the table is full of blocked keys');
    assert.equal(rl.hit('fresh', 1), false);
    for (let i = 0; i < 10; i++) assert.ok(rl.retryAfter(`b${i}`, 1) > 0, 'no blocked key was evicted');
    rl.unhit('b3'); // b3 drops below the limit: it is the one evicted
    assert.equal(rl.retryAfter('fresh', 1), 0);
    assert.equal(rl.hit('fresh', 1), true);
    assert.ok(!rl.entries.has('b3') && rl.entries.has('b0'));
    assert.equal(rl.retryAfter('other', 1001), 0, 'expired keys are pruned to make room');
});

test('rate limiter with evictBlocked admits a fresh key when full of blocked keys', () => {
    const rl = new auth.RateLimiter({ limit: 2, windowMs: 1000, maxKeys: 10, evictBlocked: true });
    for (let i = 0; i < 10; i++) { rl.hit(`b${i}`, 0); rl.hit(`b${i}`, 0); }
    assert.equal(rl.retryAfter('fresh', 1), 0, 'a flood of blocked keys does not lock out a new key');
    assert.equal(rl.hit('fresh', 1), true);
    assert.ok(!rl.entries.has('b0') && rl.entries.has('b1'), 'the oldest blocked key was evicted');
    assert.equal(rl.entries.size, 10);
});

test('rate limiter prune stops at the first live entry and keeps live keys', () => {
    const rl = new auth.RateLimiter({ limit: 5, windowMs: 1000 });
    rl.hit('a', 0); rl.hit('b', 500); rl.hit('c', 900);
    rl.prune(1000);
    assert.deepEqual([...rl.entries.keys()], ['b', 'c']);
    rl.hit('a', 1200); // new window re-inserts at the end
    rl.prune(1600);
    assert.deepEqual([...rl.entries.keys()], ['c', 'a']);
});

test('recent logins: known IP keys per account, expiring and bounded', () => {
    const rl = new auth.RecentLogins({ ttlMs: 1000, maxAccounts: 2, maxPerAccount: 2 });
    rl.add('alice', 'ip1', 0);
    assert.equal(rl.has('alice', 'ip1', 1), true);
    assert.equal(rl.has('alice', 'ip2', 1), false);
    assert.equal(rl.has('bob', 'ip1', 1), false, 'per account');
    assert.equal(rl.has('alice', 'ip1', 1000), false, 'expires after the TTL');
    rl.add('alice', 'ip1', 0); rl.add('alice', 'ip2', 0); rl.add('alice', 'ip3', 0);
    assert.equal(rl.has('alice', 'ip1', 1), false, 'oldest IP key dropped beyond maxPerAccount');
    assert.equal(rl.has('alice', 'ip3', 1), true);
    rl.add('bob', 'ip1', 0); rl.add('carol', 'ip1', 0);
    assert.equal(rl.has('alice', 'ip3', 1), false, 'oldest account dropped beyond maxAccounts');
    assert.equal(rl.has('carol', 'ip1', 1), true);
});

test('rate limiter: unhit refunds one attempt', () => {
    const rl = new auth.RateLimiter({ limit: 2, windowMs: 1000 });
    rl.hit('k', 0); rl.hit('k', 0);
    assert.ok(rl.retryAfter('k', 1) > 0);
    rl.unhit('k');
    assert.equal(rl.retryAfter('k', 1), 0);
    rl.unhit('missing'); // no-op
});

test('ipKey groups IPv6 by /64 and keeps IPv4', () => {
    assert.equal(auth.ipKey('203.0.113.7'), '203.0.113.7');
    assert.equal(auth.ipKey('::ffff:203.0.113.7'), '203.0.113.7');
    const k = auth.ipKey('2001:db8:1:2::1');
    for (const ip of ['2001:db8:1:2:ffff:ffff:ffff:ffff', '2001:0DB8:0001:0002::abcd', '2001:db8:1:2:3:4:5:6']) assert.equal(auth.ipKey(ip), k, ip);
    assert.notEqual(auth.ipKey('2001:db8:1:3::1'), k, 'another /64');
    assert.equal(auth.ipKey('::1'), auth.ipKey('::2'));
});

test('scrypt semaphore: bounded running and queued jobs', async () => {
    const sem = new auth.Semaphore({ max: 2, maxQueue: 3 });
    const order = [];
    const slots = [];
    for (let i = 0; i < 5; i++) {
        const p = sem.tryAcquire();
        assert.ok(p, `slot ${i} accepted`);
        slots.push(p.then((release) => { order.push(i); return release; }));
    }
    assert.equal(sem.hasRoom(), false);
    assert.equal(sem.tryAcquire(), null, 'full: refused at once');
    const r0 = await slots[0];
    const r1 = await slots[1];
    assert.deepEqual(order, [0, 1], 'only two run');
    r0();
    r0(); // releasing twice is harmless
    await slots[2];
    assert.deepEqual(order, [0, 1, 2]);
    assert.equal(sem.running, 2);
    r1();
    (await slots[3])();
    (await slots[4])();
    (await slots[2])();
    assert.equal(sem.running, 0);
    assert.equal(sem.hasRoom(), true);
});

test('account store: setPassword creates or replaces a password atomically', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-auth-pw-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new auth.AccountStore(dir);
    store.init();
    assert.equal(await store.create('alice', 'old-password'), true);
    const created = (await store.get('alice')).created;
    assert.equal(await store.setPassword('alice', 'new-password'), false, 'existing account updated');
    const rec = await store.get('alice');
    assert.equal(rec.created, created);
    assert.equal(await auth.verifyPassword('new-password', rec), true);
    assert.equal(await auth.verifyPassword('old-password', rec), false);
    assert.equal(await store.setPassword('bob', 'bob-password'), true, 'missing account created');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['alice.json', 'bob.json'], 'no temp files left');
});

test('log retention deletes day files older than the limit only', (t) => {
    const { pruneLogs } = require('../lib/logs.cjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mu-logs-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const type of ['LOG', 'LOG_CHAT']) {
        fs.mkdirSync(path.join(dir, type));
        for (const day of ['2026-11-01', '2026-12-01', '2026-12-02', '2026-12-16']) fs.writeFileSync(path.join(dir, type, `${day}.txt`), 'x');
        fs.writeFileSync(path.join(dir, type, 'notes.txt'), 'keep');
    }
    assert.equal(pruneLogs(dir, 14, new Date(2026, 11, 16, 12)), 4);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'LOG_CHAT')).sort(), ['2026-12-02.txt', '2026-12-16.txt', 'notes.txt']);
    assert.equal(pruneLogs(path.join(dir, 'missing'), 14), 0);
});

test('sessions: random tokens, expiry, per-account cap', () => {
    const s = new auth.SessionStore({ ttlMs: 1000, maxPerAccount: 2 });
    const t1 = s.create('alice', 0);
    const t2 = s.create('alice', 1);
    assert.match(t1, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(t1, t2);
    assert.equal(s.get(t1, 10).account, 'alice');
    const t3 = s.create('alice', 2);
    assert.equal(s.get(t1, 10), null, 'oldest session dropped at the cap');
    assert.equal(s.get(t2, 10).account, 'alice');
    assert.equal(s.get(t3, 1002), null, 'expired');
    assert.equal(s.get('nope', 0), null);
    assert.equal(s.get(undefined, 0), null);
    s.delete(t2);
    assert.equal(s.get(t2, 10), null);
});

test('cookie parsing', () => {
    const c = auth.parseCookies('a=1; mu_session=abc ; constructor=x;b');
    assert.equal(c.a, '1');
    assert.equal(c.mu_session, 'abc');
    assert.equal(c.constructor, 'x');
    assert.deepEqual(auth.parseCookies(undefined), Object.create(null));
});
