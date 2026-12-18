// Compressed streams for zlib.js to read, written by each of two compressors:
// zlib, through stock Node, and miniz, through this runtime. Two compressors
// can both be right and differ in every byte, so what zlib.js checks is that
// each reads what the other wrote.
//
//   node runtime/test/zlib-fixtures.js                    # writes zlib's
//   build/host-node/node runtime/test/zlib-fixtures.js    # writes this runtime's
//
// Each writes its own half of zlib-fixtures.json and leaves the other. Run both
// after changing a recipe.

'use strict';

const zlib = require('zlib');

const C = zlib.constants;

// The same bytes wherever this runs.
function generator(seed) {
    let state = seed >>> 0;

    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;

        return state >>> 8;
    };
}

const vocabulary = ('the quick brown fox jumps over a lazy dog while tessel boards blink their lights and ' +
    'compress every packet twice before sending it across the wire to nobody in particular').split(' ');

function words(count, seed) {
    const next = generator(seed);
    const out = [];

    for (let i = 0; i < count; i++) {
        out.push(vocabulary[next() % vocabulary.length]);
    }

    return Buffer.from(out.join(' '));
}

function noise(length, seed) {
    const next = generator(seed);
    const out = Buffer.alloc(length);

    for (let i = 0; i < length; i++) {
        out[i] = next() & 0xff;
    }

    return out;
}

const text = words(260, 1);
const dictionary = words(60, 2);

// A gzip member with every optional part of its header, around a raw deflate
// stream: RFC 1952. Neither compressor writes these, and plenty of files have
// them.
function gzipWithEverything(raw, contents) {
    const FTEXT = 1, FHCRC = 2, FEXTRA = 4, FNAME = 8, FCOMMENT = 16;
    const extra = Buffer.from('Ap\x04\x00abcd', 'latin1');
    const head = Buffer.concat([
        Buffer.from([0x1f, 0x8b, 8, FTEXT | FHCRC | FEXTRA | FNAME | FCOMMENT, 0x15, 0xcd, 0x5b, 0x07, 0, 3]),
        Buffer.from([extra.length & 0xff, extra.length >> 8]),
        extra,
        Buffer.from('fixture.txt\0', 'latin1'),
        Buffer.from('a comment, with a comma\0', 'latin1')
    ]);
    const headCrc = Buffer.alloc(2);
    const tail = Buffer.alloc(8);

    headCrc.writeUInt16LE(zlib.crc32(head) & 0xffff);
    tail.writeUInt32LE(zlib.crc32(contents), 0);
    tail.writeUInt32LE(contents.length, 4);

    return Buffer.concat([head, headCrc, raw, tail]);
}

// name -> how it is written, how it is read, and what it holds if not `text`.
const recipes = {
    'gzip': { write: () => zlib.gzipSync(text), read: 'gunzipSync' },
    'gzip, level 1': { write: () => zlib.gzipSync(text, { level: 1 }), read: 'gunzipSync' },
    'gzip, level 9': { write: () => zlib.gzipSync(text, { level: 9 }), read: 'unzipSync' },
    'deflate': { write: () => zlib.deflateSync(text), read: 'inflateSync' },
    'deflate, level 0': { write: () => zlib.deflateSync(text, { level: 0 }), read: 'inflateSync' },
    'deflate, level 3': { write: () => zlib.deflateSync(text, { level: 3 }), read: 'unzipSync' },
    'deflate, a 512 byte window': {
        write: () => zlib.deflateSync(text, { windowBits: 9 }),
        read: 'inflateSync',
        readOptions: { windowBits: 9 }
    },
    'deflate, a 4096 byte window, noise and words': {
        write: () => zlib.deflateSync(Buffer.concat([noise(600, 5), words(900, 6), noise(600, 5)]), { windowBits: 12 }),
        read: 'inflateSync',
        holds: () => Buffer.concat([noise(600, 5), words(900, 6), noise(600, 5)])
    },
    'deflate, Huffman only': { write: () => zlib.deflateSync(text, { strategy: C.Z_HUFFMAN_ONLY }), read: 'inflateSync' },
    'deflate, run lengths only': {
        write: () => zlib.deflateSync(Buffer.from('aaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbcdddddddddd'.repeat(40)), { strategy: C.Z_RLE }),
        read: 'inflateSync',
        holds: () => Buffer.from('aaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbcdddddddddd'.repeat(40))
    },
    'deflate, fixed codes': { write: () => zlib.deflateSync(text, { strategy: C.Z_FIXED }), read: 'inflateSync' },
    'deflate, filtered': { write: () => zlib.deflateSync(text, { strategy: C.Z_FILTERED }), read: 'inflateSync' },
    'deflate, with a dictionary': {
        write: () => zlib.deflateSync(text, { dictionary }),
        read: 'inflateSync',
        readOptions: { dictionary }
    },
    'raw deflate': { write: () => zlib.deflateRawSync(text), read: 'inflateRawSync' },
    'raw deflate, with a dictionary': {
        write: () => zlib.deflateRawSync(text, { dictionary }),
        read: 'inflateRawSync',
        readOptions: { dictionary }
    },
    'raw deflate, flushed twice on the way': {
        write: () => Buffer.concat([
            zlib.deflateRawSync(text.subarray(0, 300), { finishFlush: C.Z_SYNC_FLUSH }),
            zlib.deflateRawSync(text.subarray(300, 900), { finishFlush: C.Z_FULL_FLUSH }),
            zlib.deflateRawSync(text.subarray(900))
        ]),
        read: 'inflateRawSync'
    },
    'gzip, nothing in it': { write: () => zlib.gzipSync(''), read: 'gunzipSync', holds: () => Buffer.alloc(0) },
    'gzip, two members': {
        write: () => Buffer.concat([zlib.gzipSync(text.subarray(0, 700)), zlib.gzipSync(text.subarray(700))]),
        read: 'gunzipSync'
    },
    'gzip, every header field': {
        write: () => gzipWithEverything(zlib.deflateRawSync(text), text),
        read: 'gunzipSync'
    },
    'deflate, 100,000 zeros': {
        write: () => zlib.deflateSync(Buffer.alloc(100000)),
        read: 'inflateSync',
        holds: () => Buffer.alloc(100000)
    }
};

module.exports = { dictionary, generator, noise, recipes, text, words };

if (require.main === module) {
    const fs = require('fs');
    const path = require('path');

    const file = path.join(__dirname, 'zlib-fixtures.json');
    const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    const mine = {};

    for (const [name, recipe] of Object.entries(recipes)) {
        mine[name] = recipe.write().toString('base64');
    }

    all[process.versions.v8 ? 'zlib' : 'miniz'] = mine;
    fs.writeFileSync(file, JSON.stringify(all, null, 1) + '\n');
    console.log(`wrote ${Object.keys(mine).length} streams as ${process.versions.v8 ? 'zlib' : 'miniz'}`);
}
