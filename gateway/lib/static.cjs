'use strict';
// Static file serving for web/: MIME types, ETag/Last-Modified revalidation,
// single byte ranges (the 220 MB shell_login.data is streamed, never buffered)
// and containment checks against directory traversal.

const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream');

// Same table as web/serve.cjs.
const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.cjs': 'application/javascript; charset=utf-8',
    '.wasm': 'application/wasm',
    '.data': 'application/octet-stream',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.musav': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
};

function mimeType(file) {
    return MIME_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

// Maps a URL pathname to a file under `root`, or null when the path is not
// allowed (bad encoding, NUL, dot segments or dotfiles, escaping the root).
function resolvePath(root, pathname) {
    let decoded;
    try {
        decoded = decodeURIComponent(pathname);
    } catch {
        return null;
    }
    if (decoded.includes('\0') || decoded.includes('\\')) return null;
    const segments = decoded.split('/').filter(Boolean);
    if (segments.some((s) => s.startsWith('.'))) return null;
    const full = path.resolve(root, ...segments);
    if (full !== root && !full.startsWith(root + path.sep)) return null;
    return full;
}

// Stats a file under root, following symlinks only when they stay inside it.
async function statInside(root, file) {
    try {
        const [real, realRoot] = await Promise.all([fs.promises.realpath(file), fs.promises.realpath(root)]);
        if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
        const st = await fs.promises.stat(real);
        return st.isFile() ? { file: real, stat: st } : null;
    } catch {
        return null;
    }
}

function etagFor(stat) {
    return `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
}

// Parses a single "bytes=a-b" range. Returns {start,end}, 'invalid' (416) or
// null (serve the whole file: no header, multiple ranges or unknown unit).
function parseRange(header, size) {
    if (typeof header !== 'string') return null;
    const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if (!m) return null;
    let start;
    let end;
    if (m[1] === '' && m[2] === '') return null;
    if (m[1] === '') {
        const suffix = Number(m[2]);
        if (suffix === 0) return 'invalid';
        start = Math.max(0, size - suffix);
        end = size - 1;
    } else {
        start = Number(m[1]);
        end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    }
    if (start >= size || start > end) return 'invalid';
    return { start, end };
}

function notModified(req, etag, stat) {
    const inm = req.headers['if-none-match'];
    if (inm) return inm.split(',').some((t) => t.trim() === '*' || t.trim().replace(/^W\//, '') === etag);
    const ims = Date.parse(req.headers['if-modified-since'] || '');
    return !Number.isNaN(ims) && Math.floor(stat.mtimeMs / 1000) * 1000 <= ims;
}

// Sends a file (GET or HEAD) with caching and range support.
function sendFile(req, res, file, stat, cacheControl) {
    const etag = etagFor(stat);
    const headers = {
        'Content-Type': mimeType(file),
        'Cache-Control': cacheControl,
        ETag: etag,
        'Last-Modified': stat.mtime.toUTCString(),
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
    };

    if (notModified(req, etag, stat)) {
        res.writeHead(304, headers);
        res.end();
        return;
    }

    let range = parseRange(req.headers.range, stat.size);
    const ifRange = req.headers['if-range'];
    if (range && ifRange && ifRange !== etag && ifRange !== headers['Last-Modified']) range = null;
    if (range === 'invalid') {
        res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
    }

    let status = 200;
    let start = 0;
    let end = stat.size - 1;
    if (range) {
        status = 206;
        ({ start, end } = range);
        headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    }
    headers['Content-Length'] = stat.size === 0 ? 0 : end - start + 1;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || stat.size === 0) {
        res.end();
        return;
    }
    pipeline(fs.createReadStream(file, { start, end }), res, () => {
        // Client aborts and read errors end the response; nothing else to do.
    });
}

module.exports = { resolvePath, statInside, sendFile, parseRange, mimeType };
