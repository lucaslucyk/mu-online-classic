'use strict';
// Client-side MU 0.97k framing for tests: chain XOR, C3/C4 SimpleModulus
// encryption (client keys Enc1/Dec2) and decoding of server frames.
// Mirrors src/client/src/Net/Network.cpp (SendFrameC1/SendFrameC3) and
// src/server/GameServer/PacketManager.cpp (EncryptBlock/DecryptBlock).

const fs = require('node:fs');
const path = require('node:path');

const REPO_DIR = path.resolve(__dirname, '..', '..', '..');
const CLIENT_DATA = path.join(REPO_DIR, 'src', 'client', 'Client', 'Data');

const XOR_FILTER = [
    0xE7, 0x6D, 0x3A, 0x89, 0xBC, 0xB2, 0x9F, 0x73,
    0x23, 0xA8, 0xFE, 0xB6, 0x49, 0x5D, 0x39, 0x5D,
    0x8A, 0xCB, 0x63, 0x8D, 0xEA, 0x7D, 0x2B, 0x5F,
    0xC3, 0xB1, 0xE9, 0x83, 0x29, 0x51, 0xE8, 0x56,
];
const SAVE_LOAD_XOR = [0x3F08A79B, 0xE25CC287, 0x93D27AB9, 0x20DEA7BF];
const ARG_XOR = [0xFC, 0xCF, 0xAB];

// Values the server checks in CGConnectAccountRecv (StartUp.dat ServerVersion=0.97.11, ServerSerial).
const CLIENT_VERSION = '09711';
const CLIENT_SERIAL = 'TbYehR2hFUPBKgZj';

function loadKey(file) {
    const buf = fs.readFileSync(file);
    if (buf.readUInt16LE(0) !== 4370 || buf.length < 54) throw new Error(`bad key file ${file}`);
    const table = (o) => [0, 1, 2, 3].map((n) => (buf.readUInt32LE(o + n * 4) ^ SAVE_LOAD_XOR[n]) >>> 0);
    return { mod: table(6), key: table(22), xor: table(38) };
}

const ENC_KEY = loadKey(path.join(CLIENT_DATA, 'Enc1.dat')); // client -> server
const DEC_KEY = loadKey(path.join(CLIENT_DATA, 'Dec2.dat')); // server -> client

// Copies `count` bits MSB-first, OR-ing into target (same as CPacketManager::AddBits).
function addBits(target, targetPos, source, sourcePos, count) {
    for (let i = 0; i < count; i++) {
        const s = sourcePos + i;
        if ((source[s >> 3] >> (7 - (s & 7))) & 1) {
            const t = targetPos + i;
            target[t >> 3] |= 1 << (7 - (t & 7));
        }
    }
    return targetPos + count;
}

const u32le = (v) => Uint8Array.of(v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF);
const readU32le = (b) => (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;

function encryptBlock(k, src, size) {
    const enc = [0, 0, 0, 0];
    let encValue = 0;
    for (let n = 0; n < 4; n++) {
        const word = src[n * 2] | (src[n * 2 + 1] << 8);
        const v = (k.xor[n] ^ word ^ encValue) >>> 0;
        enc[n] = (Math.imul(v, k.key[n]) >>> 0) % k.mod[n];
        encValue = enc[n] & 0xFFFF;
    }
    for (let n = 0; n < 3; n++) enc[n] = (enc[n] ^ k.xor[n] ^ (enc[n + 1] & 0xFFFF)) >>> 0;
    const out = new Uint8Array(11);
    let pos = 0;
    for (let n = 0; n < 4; n++) {
        const b = u32le(enc[n]);
        pos = addBits(out, pos, b, 0, 16);
        pos = addBits(out, pos, b, 22, 2);
    }
    let checksum = 0xF8;
    for (let n = 0; n < 8; n++) checksum ^= src[n];
    addBits(out, pos, Uint8Array.of((checksum ^ size ^ 0x3D) & 0xFF, checksum), 0, 16);
    return out;
}

function decryptBlock(k, src) {
    const dec = [0, 0, 0, 0];
    let pos = 0;
    for (let n = 0; n < 4; n++) {
        const t = new Uint8Array(4);
        addBits(t, 0, src, pos, 16); pos += 16;
        addBits(t, 22, src, pos, 2); pos += 2;
        dec[n] = readU32le(t);
    }
    for (let n = 2; n >= 0; n--) dec[n] = (dec[n] ^ k.xor[n] ^ (dec[n + 1] & 0xFFFF)) >>> 0;
    const out = new Uint8Array(8);
    let value = 0;
    for (let n = 0; n < 4; n++) {
        const w = ((((Math.imul(k.key[n], dec[n]) >>> 0) % k.mod[n]) ^ k.xor[n]) ^ value) & 0xFFFF;
        out[n * 2] = w & 0xFF;
        out[n * 2 + 1] = w >> 8;
        value = dec[n] & 0xFFFF;
    }
    const t = new Uint8Array(4);
    addBits(t, 0, src, pos, 16);
    let checksum = 0xF8;
    for (let n = 0; n < 8; n++) checksum ^= out[n];
    if (checksum !== t[1]) return null;
    return { bytes: out, size: t[0] ^ t[1] ^ 0x3D };
}

function encrypt(k, plain) {
    const blocks = Math.ceil(plain.length / 8);
    const out = new Uint8Array(blocks * 11);
    for (let b = 0; b < blocks; b++) {
        const chunk = new Uint8Array(8);
        chunk.set(plain.subarray(b * 8, b * 8 + 8));
        out.set(encryptBlock(k, chunk, Math.min(8, plain.length - b * 8)), b * 11);
    }
    return out;
}

function decrypt(k, body) {
    if (body.length === 0 || body.length % 11 !== 0) return null;
    const parts = [];
    for (let o = 0; o < body.length; o += 11) {
        const r = decryptBlock(k, body.subarray(o, o + 11));
        if (!r) return null;
        parts.push(r.bytes.subarray(0, r.size));
    }
    return Buffer.concat(parts);
}

function chainXor(pkt) {
    for (let i = 3; i < pkt.length; i++) pkt[i] ^= pkt[i - 1] ^ XOR_FILTER[i & 0x1F];
    return pkt;
}

// `plain` is a C1 packet [C1][size][head][sub]... (size is filled in).
function frameC1(plain) {
    const pkt = Uint8Array.from(plain);
    pkt[0] = 0xC1;
    pkt[1] = pkt.length;
    return chainXor(pkt);
}

// Client C3/C4 framing: chain XOR, size byte replaced by the send serial,
// then pkt[1..] SimpleModulus-encrypted (Network.cpp SendFrameC3 / SendLarge).
function frameEncrypted(plain, serial) {
    const pkt = chainXor(Uint8Array.from(plain));
    pkt[1] = serial & 0xFF;
    const body = encrypt(ENC_KEY, pkt.subarray(1));
    const total = body.length + 2;
    if (total < 256) {
        const out = new Uint8Array(total);
        out[0] = 0xC3; out[1] = total; out.set(body, 2);
        return out;
    }
    const out = new Uint8Array(body.length + 3);
    out[0] = 0xC4; out[1] = out.length >> 8; out[2] = out.length & 0xFF; out.set(body, 3);
    return out;
}

// Decodes one server frame to { head, sub, payload } where payload is the
// plain packet in C1/C2 layout (encrypted frames lose their serial byte).
function decodeServerFrame(frame) {
    const f = Uint8Array.from(frame);
    if (f[0] === 0xC1) return { enc: false, head: f[2], sub: f[3], payload: f };
    if (f[0] === 0xC2) return { enc: false, head: f[3], sub: f[4], payload: f };
    if (f[0] === 0xC3 || f[0] === 0xC4) {
        const hdr = f[0] === 0xC3 ? 2 : 3;
        const plain = decrypt(DEC_KEY, f.subarray(hdr));
        if (!plain) return null;
        // plain = [serial][head][sub]...; rebuild as C1/C2 [hdr...][head][sub]...
        const out = new Uint8Array(plain.length - 1 + hdr);
        out[0] = hdr === 2 ? 0xC1 : 0xC2;
        if (hdr === 2) out[1] = out.length & 0xFF; else { out[1] = out.length >> 8; out[2] = out.length & 0xFF; }
        out.set(plain.subarray(1), hdr);
        return { enc: true, head: out[hdr], sub: out[hdr + 1], payload: out };
    }
    return null;
}

function writeAscii(pkt, offset, text, max) {
    for (let i = 0; i < Math.min(text.length, max); i++) pkt[offset + i] = text.charCodeAt(i);
}

// C1/C3 F1 01 login exactly as CNetwork::SendLogin builds it (49 bytes).
function loginPacket(account, password, tick = 1234) {
    const pkt = new Uint8Array(49);
    pkt[0] = 0xC1; pkt[1] = 49; pkt[2] = 0xF1; pkt[3] = 0x01;
    for (let i = 0; i < 10; i++) {
        const a = i < account.length ? account.charCodeAt(i) : 0;
        const p = i < password.length ? password.charCodeAt(i) : 0;
        pkt[4 + i] = a ^ ARG_XOR[i % 3];
        pkt[14 + i] = p ^ ARG_XOR[i % 3];
    }
    pkt[24] = tick & 0xFF; pkt[25] = (tick >> 8) & 0xFF; pkt[26] = (tick >> 16) & 0xFF; pkt[27] = (tick >>> 24) & 0xFF;
    writeAscii(pkt, 28, CLIENT_VERSION, 5);
    writeAscii(pkt, 33, CLIENT_SERIAL, 16);
    return pkt;
}

function characterListRequest() {
    return Uint8Array.of(0xC1, 0x04, 0xF3, 0x00);
}

function characterCreate(name, dbClass) {
    const pkt = new Uint8Array(15);
    pkt[0] = 0xC1; pkt[1] = 15; pkt[2] = 0xF3; pkt[3] = 0x01;
    writeAscii(pkt, 4, name, 10);
    pkt[14] = dbClass;
    return pkt;
}

function characterSelect(name) {
    const pkt = new Uint8Array(14);
    pkt[0] = 0xC1; pkt[1] = 14; pkt[2] = 0xF3; pkt[3] = 0x03;
    writeAscii(pkt, 4, name, 10);
    return pkt;
}

function chat(name, message) {
    const pkt = new Uint8Array(73);
    pkt[0] = 0xC1; pkt[1] = 73; pkt[2] = 0x00;
    writeAscii(pkt, 3, name, 10);
    writeAscii(pkt, 13, message, 59);
    return pkt;
}

module.exports = {
    REPO_DIR,
    frameC1,
    frameEncrypted,
    decodeServerFrame,
    loginPacket,
    characterListRequest,
    characterCreate,
    characterSelect,
    chat,
};
