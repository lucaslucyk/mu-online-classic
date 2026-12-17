'use strict';
// Cloudflare Access mode: maps a verified Access email to one game account.
//
// <saveDir>/identities/
//   email-<sha256(email)>.json    {"email","account","created"}  the mapping
//   account-<account>.json        {"emailSha256","created"}      the account's claim
// The claim file makes "one email per account" atomic: it is created with an
// exclusive hard link, so two players can never take the same new name.
// Both are written to a temp file, fsynced, then linked (new) or renamed
// (admin --link-identity: the email file only) into place. A claim whose email
// file is missing or points elsewhere (an interrupted claim) is an orphan:
// --link-identity may replace it.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { canonicalAccount } = require('./auth.cjs');
const { normalizeEmail } = require('./access.cjs');

function emailSha256(email) {
    return crypto.createHash('sha256').update(email, 'utf8').digest('hex');
}

async function readJson(file) {
    let text;
    try {
        text = await fs.promises.readFile(file, 'utf8');
    } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw e;
    }
    return JSON.parse(text);
}

// Writes `data` to `target` atomically. exclusive: never replaces an existing
// file (returns false then); otherwise replaces it.
async function writeAtomic(target, data, { exclusive }) {
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const fh = await fs.promises.open(tmp, 'wx', 0o600);
    try {
        await fh.writeFile(JSON.stringify(data) + '\n');
        await fh.sync();
    } finally {
        await fh.close();
    }
    try {
        if (exclusive) await fs.promises.link(tmp, target);
        else await fs.promises.rename(tmp, target);
        return true;
    } catch (e) {
        if (exclusive && e.code === 'EEXIST') return false;
        throw e;
    } finally {
        // The temp name is gone after a rename; after a link (or a failure) it is removed here.
        await fs.promises.unlink(tmp).catch(() => {});
    }
}

class IdentityStore {
    // saveDir: MU_SAVE_DIR (game saves, auth/ and identities/ live there).
    constructor(saveDir) {
        this.saveDir = saveDir;
        this.dir = path.join(saveDir, 'identities');
        this.authDir = path.join(saveDir, 'auth');
    }

    init() {
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    }

    emailFile(email) {
        return path.join(this.dir, `email-${emailSha256(email)}.json`);
    }

    claimFile(account) {
        if (canonicalAccount(account) !== account) throw new Error('non-canonical account name');
        return path.join(this.dir, `account-${account}.json`);
    }

    // The game account linked to this email, or null.
    async accountFor(email) {
        const e = normalizeEmail(email);
        if (!e) return null;
        const rec = await readJson(this.emailFile(e));
        if (!rec || rec.email !== e) return null;
        const account = canonicalAccount(rec.account);
        return account === rec.account ? account : null;
    }

    // True when the name already belongs to someone: game data
    // (account_<name>.dat, any case), a password account, a linked email or a
    // GameMaster.txt entry (whoever took that name would get its GM rights).
    async accountInUse(account) {
        const names = await fs.promises.readdir(this.saveDir).catch((e) => {
            if (e.code === 'ENOENT') return [];
            throw e;
        });
        const dat = `account_${account}.dat`;
        if (names.some((n) => n.toLowerCase() === dat)) return true;
        if (fs.existsSync(path.join(this.authDir, `${account}.json`))) return true;
        if (fs.existsSync(this.claimFile(account))) return true;
        return (await this.gameMasterAccounts()).has(account);
    }

    // The account names of <saveDir>/GameMaster.txt, lowercased. Format: gateway/SERVER.md;
    // read like src/server/GameServer/GameMaster.cpp (CReadScript): a stream of
    // `"account" "character" level` entries, `//` comments, up to a bare `end`.
    async gameMasterAccounts() {
        let text;
        try {
            text = await fs.promises.readFile(path.join(this.saveDir, 'GameMaster.txt'), 'latin1');
        } catch (e) {
            if (e.code === 'ENOENT') return new Set();
            throw e;
        }
        const tokens = [];
        for (const m of text.matchAll(/\/\/[^\n]*|"([^"\n]*)"?|([A-Za-z][A-Za-z0-9._]*)|[0-9.*-]+|\S/g)) {
            if (m[0].startsWith('//')) continue;
            if (m[2] === 'end') break;
            tokens.push(m[1] !== undefined ? m[1] : m[0]);
        }
        const accounts = new Set();
        for (let i = 0; i < tokens.length; i += 3) accounts.add(tokens[i].toLowerCase());
        return accounts;
    }

    // An orphan claim: its email file is missing or links that email elsewhere.
    async orphanClaim(account, claim) {
        if (!claim || typeof claim.emailSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(claim.emailSha256)) return true;
        const rec = await readJson(path.join(this.dir, `email-${claim.emailSha256}.json`));
        return !rec || rec.account !== account;
    }

    // First-visit choice: links the email to a new, unused account name.
    // Returns { ok: true, account } or { ok: false, code } with code
    // 'invalid' | 'linked' (this email already has an account) | 'taken'.
    async claim(email, name) {
        const e = normalizeEmail(email);
        const account = canonicalAccount(name);
        if (!e || !account) return { ok: false, code: 'invalid' };
        if (await this.accountFor(e)) return { ok: false, code: 'linked' };
        if (await this.accountInUse(account)) return { ok: false, code: 'taken' };
        const created = new Date().toISOString();
        const hash = emailSha256(e);
        if (!(await writeAtomic(this.claimFile(account), { emailSha256: hash, created }, { exclusive: true }))) return { ok: false, code: 'taken' };
        let linked = false;
        try {
            linked = await writeAtomic(this.emailFile(e), { email: e, account, created }, { exclusive: true });
        } finally {
            if (!linked) await this.dropClaim(account, hash);
        }
        if (!linked) return { ok: false, code: 'linked' };
        // Until the email file existed the claim looked orphaned, so an admin
        // --link-identity may have replaced it meanwhile: then the name is theirs.
        const claim = await readJson(this.claimFile(account)).catch(() => null);
        if (!claim || claim.emailSha256 !== hash) {
            await fs.promises.unlink(this.emailFile(e)).catch(() => {});
            return { ok: false, code: 'taken' };
        }
        return { ok: true, account };
    }

    // Removes the account's claim only while it still belongs to this email hash.
    async dropClaim(account, hash) {
        const claim = await readJson(this.claimFile(account)).catch(() => null);
        if (claim && claim.emailSha256 === hash) await fs.promises.unlink(this.claimFile(account)).catch(() => {});
    }

    // Takes the account's claim for this email hash: creates it exclusively when
    // there is none, keeps it when it already has this hash, and replaces it only
    // when it is an orphan. Throws when another linked email holds it.
    async takeClaim(account, hash, created) {
        const file = this.claimFile(account);
        for (let attempt = 0; attempt < 3; attempt++) {
            if (await writeAtomic(file, { emailSha256: hash, created }, { exclusive: true })) return;
            const claim = await readJson(file).catch((err) => {
                if (err instanceof SyntaxError) return {}; // unreadable: no email can own it
                throw err;
            });
            if (claim === null) continue; // removed meanwhile: create it again
            if (claim.emailSha256 === hash) return;
            if (!(await this.orphanClaim(account, claim))) {
                throw new Error(`account ${account} is already linked to another email (${path.relative(this.saveDir, file)})`);
            }
            await fs.promises.unlink(file).catch((err) => {
                if (err.code !== 'ENOENT') throw err;
            });
        }
        throw new Error(`account ${account}: the claim changed concurrently, try again`);
    }

    // Admin (server.cjs --link-identity): links the email to any account name,
    // existing game data included. Refuses an account linked to another email.
    // Returns { account, previous } (previous: the email's old account or null).
    async link(email, name) {
        const e = normalizeEmail(email);
        if (!e) throw new Error(`not an email address: '${email}'`);
        const account = canonicalAccount(name);
        if (!account) throw new Error('Account must be 1-10 characters: letters, digits or _');
        const hash = emailSha256(e);
        const now = new Date().toISOString();
        await this.takeClaim(account, hash, now);
        const old = await readJson(this.emailFile(e));
        const previous = old && old.account !== account ? canonicalAccount(old.account) : null;
        await writeAtomic(this.emailFile(e), { email: e, account, created: now }, { exclusive: false });
        if (previous) {
            // The email moved: free its old account's claim if it pointed here.
            const oldClaim = await readJson(this.claimFile(previous)).catch(() => null);
            if (oldClaim && oldClaim.emailSha256 === hash) await fs.promises.unlink(this.claimFile(previous)).catch(() => {});
        }
        return { account, previous };
    }
}

module.exports = { IdentityStore, emailSha256 };
