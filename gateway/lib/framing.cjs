'use strict';
// Splits a MU byte stream into protocol frames by their header:
//   C1/C3: [type][size u8]...        C2/C4: [type][size u16 big-endian]...
// The browser client can put several frames in one WebSocket message (after a
// blocked write) or, in theory, split one; the GameServer wants exactly one
// frame per SoloServer_ReceiveClientPacketFor call.

// Largest client frame the GameServer accepts (PacketManager reassembly buffer).
const MAX_CLIENT_FRAME = 2047;

class FrameError extends Error {}

// Header length and minimum frame size per frame type.
function headerInfo(type) {
    if (type === 0xC1 || type === 0xC3) return { sizeBytes: 1, minSize: 3 };
    if (type === 0xC2 || type === 0xC4) return { sizeBytes: 2, minSize: 4 };
    return null;
}

class FrameSplitter {
    // maxFrame: largest accepted frame; also bounds the partial buffer.
    constructor(maxFrame = MAX_CLIENT_FRAME) {
        this.maxFrame = maxFrame;
        this.partial = Buffer.alloc(0);
    }

    // Returns the complete frames in `chunk` (plus any buffered prefix).
    // Throws FrameError on an unknown header or a size outside the limits;
    // the stream cannot be resynchronised after that, so close the connection.
    push(chunk) {
        const buf = this.partial.length ? Buffer.concat([this.partial, chunk]) : Buffer.from(chunk);
        const frames = [];
        let off = 0;
        while (off < buf.length) {
            const info = headerInfo(buf[off]);
            if (!info) throw new FrameError(`unknown frame header 0x${buf[off].toString(16)}`);
            if (buf.length - off < 1 + info.sizeBytes) break;
            const size = info.sizeBytes === 1 ? buf[off + 1] : buf.readUInt16BE(off + 1);
            if (size < info.minSize || size > this.maxFrame) throw new FrameError(`bad frame size ${size}`);
            if (buf.length - off < size) break;
            frames.push(buf.subarray(off, off + size));
            off += size;
        }
        this.partial = off < buf.length ? Buffer.from(buf.subarray(off)) : Buffer.alloc(0);
        return frames;
    }
}

module.exports = { FrameSplitter, FrameError, MAX_CLIENT_FRAME };
