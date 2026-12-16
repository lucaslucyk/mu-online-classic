'use strict';
// Retention for the GameServer file logs under MU_LOG_DIR:
// <logDir>/<LOG_TYPE>/YYYY-MM-DD.txt, one file per type per day. The GameServer
// caps each daily file in size (src/server/GameServer/Log.cpp); this deletes
// whole days older than the retention period.

const fs = require('node:fs');
const path = require('node:path');

const DAY_FILE_RE = /^(\d{4})-(\d{2})-(\d{2})\.txt$/;

// Deletes day files whose date is more than `days` days before `now`.
// Returns how many files were deleted. Errors are ignored (best effort).
function pruneLogs(logDir, days, now = new Date()) {
    const cutoff = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - days * 24 * 3600 * 1000;
    let deleted = 0;
    let types;
    try {
        types = fs.readdirSync(logDir, { withFileTypes: true });
    } catch {
        return 0;
    }
    for (const t of types) {
        if (!t.isDirectory()) continue;
        const dir = path.join(logDir, t.name);
        let files;
        try {
            files = fs.readdirSync(dir);
        } catch {
            continue;
        }
        for (const f of files) {
            const m = DAY_FILE_RE.exec(f);
            if (!m || Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) >= cutoff) continue;
            try {
                fs.unlinkSync(path.join(dir, f));
                deleted++;
            } catch {
                // in use elsewhere or already gone
            }
        }
    }
    return deleted;
}

module.exports = { pruneLogs };
