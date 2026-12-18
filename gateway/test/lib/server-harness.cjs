'use strict';
// Loads gateway/dist/muserver-node.js the way the gateway must: NODEFS mounts
// for /Data, /saves and /logs before SoloServer_Init, index-aware callbacks.

const path = require('node:path');
const proto = require('./mu-protocol.cjs');

const DIST_DIR = path.resolve(__dirname, '..', '..', 'dist');

async function startServer({ dataDir, saveDir, logDir, difficulty = 0, expRate = 0, quiet = true }) {
    const createMuServerNode = require(path.join(DIST_DIR, 'muserver-node.js'));
    const output = [];
    const M = await createMuServerNode({
        locateFile: (f) => path.join(DIST_DIR, f),
        print: (t) => { output.push(t); if (!quiet) console.log(t); },
        printErr: (t) => { output.push(t); if (!quiet) console.error(t); },
    });

    for (const [mountPoint, root] of [['/Data', dataDir], ['/saves', saveDir], ['/logs', logDir]]) {
        M.FS.mkdir(mountPoint);
        M.FS.mount(M.NODEFS, { root }, mountPoint);
    }

    const srv = {
        M,
        output,
        frames: [],        // { index, bytes } in emission order
        disconnects: [],   // indices, in order
        saves: 0,
    };

    M._SoloServer_SetSendCallbackEx(M.addFunction((index, ptr, size) => {
        // The view is into wasm memory: copy before it can be reused or detached.
        srv.frames.push({ index, bytes: Uint8Array.from(M.HEAPU8.subarray(ptr, ptr + size)) });
    }, 'viii'));
    M._SoloServer_SetDisconnectCallback(M.addFunction((index) => { srv.disconnects.push(index); }, 'vi'));
    M._SoloServer_SetSaveCallback(M.addFunction(() => { srv.saves++; }, 'v'));

    M._SoloServer_SetDifficulty(difficulty);
    if (expRate) M._SoloServer_SetExpRate(expRate);
    srv.initResult = M.ccall('SoloServer_Init', 'number', ['string', 'string'], ['/Data', '/saves']);

    srv.connect = (ip = '127.0.0.1') => M.ccall('SoloServer_ConnectPlayer', 'number', ['string'], [ip]);
    srv.bind = (index, account) => M.ccall('SoloServer_SetSessionAccount', 'number', ['number', 'string'], [index, account]);
    srv.disconnect = (index) => M._SoloServer_DisconnectPlayer(index);
    srv.tick = (ms) => M._SoloServer_Tick(ms);

    // Sends raw bytes as one frame; returns the ReceiveClientPacketFor result.
    srv.sendRaw = (index, bytes) => {
        const len = bytes.length;
        const ptr = M._malloc(Math.max(1, len));
        M.HEAPU8.set(bytes, ptr);
        const r = M._SoloServer_ReceiveClientPacketFor(index, ptr, len);
        M._free(ptr);
        return r;
    };

    // Per-index client state: the C3 send serial starts at 0 for each session.
    const serials = new Map();
    srv.sendC1 = (index, plain) => srv.sendRaw(index, proto.frameC1(plain));
    srv.sendC3 = (index, plain) => {
        const s = serials.get(index) || 0;
        serials.set(index, s + 1);
        return srv.sendRaw(index, proto.frameEncrypted(plain, s));
    };

    // Decoded frames for index emitted after position `from`.
    srv.framesFor = (index, from = 0) => srv.frames.slice(from)
        .filter((f) => f.index === index)
        .map((f) => proto.decodeServerFrame(f.bytes));
    srv.find = (index, head, sub, from = 0) => srv.framesFor(index, from).filter((d) => d && d.head === head && d.sub === sub);
    srv.textFor = (index, from = 0) => srv.framesFor(index, from)
        .map((d) => (d ? Buffer.from(d.payload).toString('latin1') : '')).join('\n');

    return srv;
}

module.exports = { startServer, DIST_DIR };
