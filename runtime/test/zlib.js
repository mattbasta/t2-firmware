// node:zlib — deflate, zlib and gzip streams, over miniz.
//
// Differential: every assertion must hold on stock Node as well, except those
// under `ours`, which say what this runtime leaves out. Compressed bytes are
// never compared with zlib's: two compressors can both be right. What is
// compared is that each reads the other's (zlib-fixtures.js), that what goes in
// comes out, and that what is wrong is refused in zlib's words.
//
//   runtime/test/run.sh <node>        # this runtime
//   node runtime/test/zlib.js         # the reference

'use strict';

const zlib = require('zlib');
const { Readable, Writable, pipeline } = require('stream');

const { dictionary, noise, recipes, text, words } = require('./zlib-fixtures.js');
const fixtures = require('./zlib-fixtures.json');

const C = zlib.constants;
const ours = !process.versions.v8;

let fail = 0;
const eq = (actual, expected, label) => {
    if (String(actual) !== String(expected)) {
        fail++;
        console.log('FAIL', label, '->', actual, '!=', expected);
    }
};

const ok = (value, label) => eq(Boolean(value), true, label);

const same = (actual, expected, label) => {
    if (!Buffer.isBuffer(actual) || !actual.equals(expected)) {
        fail++;
        console.log('FAIL', label, '->', Buffer.isBuffer(actual) ? `${actual.length} bytes that differ` : actual);
    }
};

// What an error says of itself, as one string.
const failure = fn => {
    try {
        fn();

        return 'did not throw';
    } catch (err) {
        return `${err.name} ${err.code} ${err.errno} ${err.message}`;
    }
};

const refused = (fn, expected, label) => eq(failure(fn), expected, label);

// The same, for an error whose message says more than is being checked.
const refusedAs = (fn, expected, label) => {
    const said = failure(fn);

    if (!said.startsWith(expected)) {
        fail++;
        console.log('FAIL', label, '->', said, 'does not start', expected);
    }
};

const call = (name, ...args) => new Promise((resolve, reject) => {
    zlib[name](...args, (err, result) => (err ? reject(err) : resolve(result)));
});

// Everything a stream gives for what it is fed, or the error it ends with.
const through = (stream, pieces) => new Promise((resolve, reject) => {
    const chunks = [];

    stream.on('data', chunk => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);

    for (const piece of pieces) {
        stream.write(piece);
    }

    stream.end();
});

const pieces = (buffer, size) => {
    const out = [];

    for (let at = 0; at < buffer.length; at += size) {
        out.push(buffer.subarray(at, at + size));
    }

    return out;
};

const hex = value => Buffer.from(value).toString('hex');

const pairs = [
    ['deflate', 'inflate', 'Deflate', 'Inflate'],
    ['gzip', 'gunzip', 'Gzip', 'Gunzip'],
    ['deflateRaw', 'inflateRaw', 'DeflateRaw', 'InflateRaw'],
    ['gzip', 'unzip', 'Gzip', 'Unzip'],
    ['deflate', 'unzip', 'Deflate', 'Unzip']
];

// Words, then bytes that will not compress, then a long run, then the words
// again from far enough back that only a full window finds them.
const mixed = Buffer.concat([words(6000, 11), noise(20000, 12), Buffer.alloc(30000, 0x61), words(6000, 11), noise(5000, 13)]);

// --- each reads the other's ----------------------------------------------------

for (const [writer, streams] of Object.entries(fixtures)) {
    for (const [name, recipe] of Object.entries(recipes)) {
        const holds = recipe.holds ? recipe.holds() : text;
        const stream = Buffer.from(streams[name], 'base64');

        same(zlib[recipe.read](stream, recipe.readOptions), holds, `${writer}'s "${name}" is read`);
    }
}

eq(Object.keys(fixtures).sort(), 'miniz,zlib', 'both compressors have written fixtures');

// --- what goes in comes out ----------------------------------------------------

for (const [deflate, inflate] of pairs) {
    for (const input of [Buffer.alloc(0), Buffer.from('a'), text, noise(1000, 3), Buffer.alloc(70000), mixed]) {
        same(zlib[`${inflate}Sync`](zlib[`${deflate}Sync`](input)), input, `${deflate} then ${inflate}, ${input.length} bytes`);
    }
}

for (const level of [-1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    const packed = zlib.deflateSync(mixed, { level });

    same(zlib.inflateSync(packed), mixed, `level ${level}`);
    ok(level === 0 ? packed.length > mixed.length : packed.length < mixed.length * 0.6, `level ${level} is the size it should be`);
}

for (const strategy of [C.Z_DEFAULT_STRATEGY, C.Z_FILTERED, C.Z_HUFFMAN_ONLY, C.Z_RLE, C.Z_FIXED]) {
    same(zlib.gunzipSync(zlib.gzipSync(mixed, { strategy })), mixed, `strategy ${strategy}`);
}

for (const windowBits of [8, 9, 10, 11, 12, 13, 14, 15]) {
    same(zlib.inflateSync(zlib.deflateSync(mixed, { windowBits })), mixed, `a window of ${windowBits} bits, read with a full one`);

    // Read with a window as small as it was written with, where zlib allows
    // one: it has no 256 byte window, and says so in different ways.
    if (windowBits > 8) {
        same(zlib.inflateRawSync(zlib.deflateRawSync(mixed, { windowBits }), { windowBits }), mixed,
            `a window of ${windowBits} bits, raw, read with the same`);
        same(zlib.gunzipSync(zlib.gzipSync(mixed, { windowBits }), { windowBits }), mixed,
            `a window of ${windowBits} bits, gzip, read with the same`);
    }
}

for (const memLevel of [1, 5, 9]) {
    same(zlib.inflateSync(zlib.deflateSync(mixed, { memLevel })), mixed, `memLevel ${memLevel}`);
}

for (const chunkSize of [64, 100, 1000, 70000]) {
    same(zlib.gunzipSync(zlib.gzipSync(mixed, { chunkSize }), { chunkSize }), mixed, `chunks of ${chunkSize}`);
}

// Anything that holds bytes, and a string.
for (const input of [text.toString(), new Uint8Array(text), new DataView(text.buffer, text.byteOffset, text.length),
    text.buffer.slice(text.byteOffset, text.byteOffset + text.length)]) {
    same(zlib.inflateSync(zlib.deflateSync(input)), text, `given a ${Object.prototype.toString.call(input)}`);
}

{
    const sixteens = new Uint16Array([1, 2, 3, 0xffff, 0x1234]);

    same(zlib.inflateSync(zlib.deflateSync(sixteens)), Buffer.from(sixteens.buffer), 'given a Uint16Array, its bytes');
    same(zlib.inflateSync(new Uint8Array(zlib.deflateSync(text))), text, 'inflate given a Uint8Array');
}

// A dictionary: both sides have it, and the stream is smaller for it.
{
    const withIt = zlib.deflateSync(text, { dictionary });

    ok(withIt.length < zlib.deflateSync(text).length, 'a dictionary makes the stream smaller');
    same(zlib.inflateSync(withIt, { dictionary }), text, 'and is read with the same one');
    same(zlib.inflateRawSync(zlib.deflateRawSync(mixed, { dictionary }), { dictionary }), mixed, 'raw, with a dictionary');
    same(zlib.inflateSync(zlib.deflateSync(mixed, { dictionary: noise(40000, 4) }), { dictionary: noise(40000, 4) }), mixed,
        'a dictionary longer than the window');
    same(zlib.inflateSync(zlib.deflateSync(text, { dictionary, windowBits: 9 }), { dictionary }), text,
        'a dictionary and a small window');

    refused(() => zlib.inflateSync(withIt), 'Error Z_NEED_DICT 2 Missing dictionary', 'a stream that wants a dictionary, given none');
    refused(() => zlib.inflateSync(withIt, { dictionary: Buffer.from('not that one') }),
        'Error Z_NEED_DICT 2 Bad dictionary', 'a stream that wants a dictionary, given another');
    same(zlib.inflateSync(zlib.deflateSync(text), { dictionary }), text, 'a dictionary nobody asked for is ignored');
}

// --- the bytes around the compressed ones --------------------------------------

// zlib's two byte header says the window and, roughly, the level.
eq([0, 1, 2, 5, 6, -1, 7, 9].map(level => hex(zlib.deflateSync(text, { level }).subarray(0, 2))).join(' '),
    '7801 7801 785e 785e 789c 789c 78da 78da', 'the zlib header for each level');
eq([8, 9, 10, 11, 12, 13, 14, 15].map(windowBits => hex(zlib.deflateSync(text, { windowBits }).subarray(0, 2))).join(' '),
    '1895 1895 2891 388d 4889 5885 6881 789c', 'the zlib header for each window');
eq(hex(zlib.deflateSync(text, { dictionary }).subarray(0, 6)), `78bb${hex(zlib.deflateSync(dictionary, { level: 0 }).subarray(-4))}`,
    'the zlib header with a dictionary, and its checksum');

{
    const gz = zlib.gzipSync(text);

    eq(hex(gz.subarray(0, 9)), '1f8b08000000000000', 'the gzip header: no name, no time');
    eq(gz.readUInt32LE(gz.length - 8), zlib.crc32(text), 'the gzip trailer: the CRC-32');
    eq(gz.readUInt32LE(gz.length - 4), text.length, 'the gzip trailer: the length');
    eq(hex(zlib.gzipSync(text, { level: 9 }).subarray(8, 9)), '02', 'gzip at level 9 says so');
    eq(hex(zlib.gzipSync(text, { level: 1 }).subarray(8, 9)), '04', 'gzip at level 1 says so');

    const z = zlib.deflateSync(text);

    same(z.subarray(2, -4), zlib.deflateRawSync(text), 'a zlib stream is a raw one with a header and a checksum');
    same(gz.subarray(10, -8), zlib.deflateRawSync(text), 'a gzip stream is a raw one with a header and a trailer');
}

// --- what is wrong is refused --------------------------------------------------

{
    const z = zlib.deflateSync(text);
    const gz = zlib.gzipSync(text);
    const raw = zlib.deflateRawSync(text);
    const flip = (buffer, at) => {
        const copy = Buffer.from(buffer);

        copy[at < 0 ? copy.length + at : at] ^= 0x10;

        return copy;
    };

    refused(() => zlib.gunzipSync(Buffer.from('not gzip at all')), 'Error Z_DATA_ERROR -3 incorrect header check', 'gunzip of text');
    refused(() => zlib.inflateSync(Buffer.from('not zlib at all')), 'Error Z_DATA_ERROR -3 incorrect header check', 'inflate of text');
    refused(() => zlib.unzipSync(Buffer.from('neither of them')), 'Error Z_DATA_ERROR -3 incorrect header check', 'unzip of text');
    refused(() => zlib.inflateSync(Buffer.from([0x79, 0x18, 0, 0])), 'Error Z_DATA_ERROR -3 unknown compression method',
        'a zlib header for another method');
    refused(() => zlib.inflateSync(Buffer.from([0x88, 0x1c, 0, 0])), 'Error Z_DATA_ERROR -3 invalid window size',
        'a zlib header for a window that cannot be');
    refused(() => zlib.inflateSync(z, { windowBits: 9 }), 'Error Z_DATA_ERROR -3 invalid window size',
        'a zlib stream that needs a larger window than it is given');
    refused(() => zlib.gunzipSync(Buffer.from([0x1f, 0x8b, 7, 0, 0, 0, 0, 0, 0, 3])),
        'Error Z_DATA_ERROR -3 unknown compression method', 'a gzip header for another method');
    refused(() => zlib.gunzipSync(Buffer.from([0x1f, 0x8b, 8, 0xe0, 0, 0, 0, 0, 0, 3])),
        'Error Z_DATA_ERROR -3 unknown header flags set', 'a gzip header with flags nobody has defined');

    refused(() => zlib.inflateSync(flip(z, -1)), 'Error Z_DATA_ERROR -3 incorrect data check', 'a zlib stream with the wrong checksum');
    refused(() => zlib.gunzipSync(flip(gz, -5)), 'Error Z_DATA_ERROR -3 incorrect data check', 'a gzip stream with the wrong CRC');
    refused(() => zlib.gunzipSync(flip(gz, -1)), 'Error Z_DATA_ERROR -3 incorrect length check', 'a gzip stream with the wrong length');

    {
        const whole = Buffer.from(fixtures.zlib['gzip, every header field'], 'base64');

        same(zlib.gunzipSync(whole), text, 'a gzip header with a CRC of its own');
        refused(() => zlib.gunzipSync(flip(whole, 12)), 'Error Z_DATA_ERROR -3 header crc mismatch', 'and that CRC wrong');
    }

    for (const [name, stream] of [['inflate', z], ['gunzip', gz], ['inflateRaw', raw], ['unzip', gz]]) {
        for (const keep of [0.5, 0.99]) {
            refused(() => zlib[`${name}Sync`](stream.subarray(0, Math.floor(stream.length * keep))),
                'Error Z_BUF_ERROR -5 unexpected end of file', `${name} of the first ${keep} of a stream`);
        }

        // Asked to stop where the input does, it gives what there was.
        const part = zlib[`${name}Sync`](stream.subarray(0, stream.length >> 1), { finishFlush: C.Z_SYNC_FLUSH });

        ok(part.length > 0 && part.length < text.length, `${name} of half a stream, not asked to finish, gives some`);
        same(part, text.subarray(0, part.length), `and it is the start of what was compressed (${name})`);
    }

    // The compressed bytes themselves. zlib says what it tripped on and miniz
    // only that it did, so the words are zlib's alone; the code is the same.
    for (const [label, bad, zlibSays] of [
        ['a block of a kind that does not exist', Buffer.from([0x07, 0, 0, 0]), 'invalid block type'],
        ['a stored block whose length does not match its complement', Buffer.from([0x01, 5, 0, 0, 0, 1, 2, 3, 4, 5]),
            'invalid stored block lengths']
    ]) {
        refused(() => zlib.inflateRawSync(bad), `Error Z_DATA_ERROR -3 ${ours ? 'invalid compressed data' : zlibSays}`, label);
    }

    refusedAs(() => zlib.inflateRawSync(noise(4000, 9)), 'Error Z_DATA_ERROR -3 ', 'raw inflate of noise');

    // A block that says it has codes of its own and then brings none. zlib
    // finds no way to end it. miniz reads every bit pattern as a zero byte that
    // took no bits, and without this runtime's own check would write zeros for
    // as long as there was room: five bytes in, everything out.
    refusedAs(() => zlib.inflateRawSync(Buffer.concat([Buffer.from([0x05]), Buffer.alloc(60)]), { maxOutputLength: 1 << 20 }),
        'Error Z_DATA_ERROR -3 ', 'a block with no codes does not decompress to zeros for ever');
    refusedAs(() => zlib.gunzipSync(Buffer.concat([Buffer.from('1f8b0800000000000003' + '3236303630363030303003300a00', 'hex'), Buffer.alloc(60)]),
        { maxOutputLength: 1 << 20 }), 'Error Z_DATA_ERROR -3 ', 'nor one that follows a block that was fine');

    // A copy from before the first byte: three bytes from one back, in a stream
    // with nothing in it yet. zlib refuses it. miniz cannot tell, and this
    // runtime gives it the zeros the window starts with (docs/omissions.md).
    if (ours) {
        same(zlib.inflateRawSync(Buffer.from([0x03, 0x02, 0x00])), Buffer.alloc(3), 'a copy from before the start reads zeros');
    } else {
        refused(() => zlib.inflateRawSync(Buffer.from([0x03, 0x02, 0x00])), 'Error Z_DATA_ERROR -3 invalid distance too far back',
            'a copy from before the start');
    }

    // What follows the end. After a zlib stream it is ignored; after a gzip
    // member it is another member, unless it is zeros.
    same(zlib.inflateSync(Buffer.concat([z, Buffer.from('trailing')])), text, 'bytes after a zlib stream are ignored');
    same(zlib.inflateRawSync(Buffer.concat([raw, Buffer.from('trailing')])), text, 'and after a raw one');
    same(zlib.gunzipSync(Buffer.concat([gz, Buffer.alloc(9)])), text, 'zeros after a gzip member are padding');
    same(zlib.gunzipSync(Buffer.concat([gz, gz, gz])), Buffer.concat([text, text, text]), 'three gzip members are one stream');
    same(zlib.unzipSync(Buffer.concat([gz, gz])), Buffer.concat([text, text]), 'for unzip too');
    refused(() => zlib.gunzipSync(Buffer.concat([gz, Buffer.from('trailing')])), 'Error Z_DATA_ERROR -3 incorrect header check',
        'anything else after a gzip member is a bad member');
    refused(() => zlib.gunzipSync(Buffer.concat([gz, gz.subarray(0, 40)])), 'Error Z_BUF_ERROR -5 unexpected end of file',
        'and half a member is half a member');

    for (const [name, stream] of [['inflate', z], ['gunzip', gz], ['inflateRaw', raw]]) {
        refused(() => zlib[`${name}Sync`](Buffer.concat([stream, stream]), { rejectGarbageAfterEnd: true }),
            'TypeError ERR_TRAILING_JUNK_AFTER_STREAM_END undefined Trailing junk found after the end of the compressed stream',
            `${name}, told to refuse what follows the end`);
        same(zlib[`${name}Sync`](stream, { rejectGarbageAfterEnd: true }), text, `${name}, told to, with nothing following`);
    }

    // Limits and arguments.
    refusedAs(() => zlib.inflateSync(zlib.deflateSync(Buffer.alloc(100000)), { maxOutputLength: 5000 }),
        'RangeError ERR_BUFFER_TOO_LARGE undefined Cannot create a Buffer larger than 5000', 'more output than is allowed');
    same(zlib.inflateSync(zlib.deflateSync(Buffer.alloc(5000)), { maxOutputLength: 5000 }), Buffer.alloc(5000), 'exactly as much as is allowed');
    refusedAs(() => zlib.deflateSync(text, { level: 10 }), 'RangeError ERR_OUT_OF_RANGE', 'a level that does not exist');
    refusedAs(() => zlib.deflateSync(text, { windowBits: 16 }), 'RangeError ERR_OUT_OF_RANGE', 'a window too large');
    refusedAs(() => zlib.deflateSync(text, { strategy: 9 }), 'RangeError ERR_OUT_OF_RANGE', 'a strategy that does not exist');
    refusedAs(() => zlib.deflateSync(text, { chunkSize: 10 }), 'RangeError ERR_OUT_OF_RANGE', 'chunks too small');
    refusedAs(() => zlib.deflateSync(text, { dictionary: 'words' }), 'TypeError ERR_INVALID_ARG_TYPE', 'a dictionary that is a string');
    refusedAs(() => zlib.deflateSync(5), 'TypeError ERR_INVALID_ARG_TYPE', 'a number to compress');
    refusedAs(() => zlib.gzip(text), 'TypeError ERR_INVALID_ARG_TYPE', 'no callback');

    // A view that lies about its length is measured by what it holds.
    {
        const liar = new Uint8Array(4);

        Object.defineProperty(liar, 'length', { get: () => 5000 });
        Object.defineProperty(liar, 'byteLength', { get: () => 5000 });
        refusedAs(() => zlib.deflateSync(liar), 'RangeError ERR_OUT_OF_RANGE', 'a view that says it is longer than it is');
    }
}

// --- crc32, and the names of things --------------------------------------------

eq(zlib.crc32('hello'), 0x3610a686, 'crc32 of a string');
eq(zlib.crc32(Buffer.from('hello')), 0x3610a686, 'crc32 of a Buffer');
eq(zlib.crc32(''), 0, 'crc32 of nothing');
eq(zlib.crc32('world', zlib.crc32('hello ')), zlib.crc32('hello world'), 'crc32 carried on');
eq(zlib.crc32('The quick brown fox jumps over the lazy dog'), 0x414fa339, 'crc32, the usual sentence');
eq(zlib.crc32(new Uint16Array([0x6568, 0x6c6c])), zlib.crc32('hell'), 'crc32 of a Uint16Array is of its bytes');
eq(zlib.crc32(Buffer.alloc(100000, 7)), 997318536, 'crc32 of 100,000 bytes');
refusedAs(() => zlib.crc32(5), 'TypeError ERR_INVALID_ARG_TYPE', 'crc32 of a number');

eq([C.Z_NO_FLUSH, C.Z_PARTIAL_FLUSH, C.Z_SYNC_FLUSH, C.Z_FULL_FLUSH, C.Z_FINISH, C.Z_BLOCK], '0,1,2,3,4,5', 'the flush constants');
eq([C.Z_OK, C.Z_STREAM_END, C.Z_NEED_DICT, C.Z_ERRNO, C.Z_STREAM_ERROR, C.Z_DATA_ERROR, C.Z_MEM_ERROR, C.Z_BUF_ERROR, C.Z_VERSION_ERROR],
    '0,1,2,-1,-2,-3,-4,-5,-6', 'the return codes');
eq([C.Z_NO_COMPRESSION, C.Z_BEST_SPEED, C.Z_BEST_COMPRESSION, C.Z_DEFAULT_COMPRESSION], '0,1,9,-1', 'the levels');
eq([C.Z_FILTERED, C.Z_HUFFMAN_ONLY, C.Z_RLE, C.Z_FIXED, C.Z_DEFAULT_STRATEGY], '1,2,3,4,0', 'the strategies');
eq([C.Z_MIN_WINDOWBITS, C.Z_MAX_WINDOWBITS, C.Z_DEFAULT_WINDOWBITS, C.Z_MIN_CHUNK, C.Z_MAX_CHUNK, C.Z_DEFAULT_CHUNK],
    '8,15,15,64,Infinity,16384', 'the limits on windows and chunks');
eq([C.Z_MIN_MEMLEVEL, C.Z_MAX_MEMLEVEL, C.Z_DEFAULT_MEMLEVEL, C.Z_MIN_LEVEL, C.Z_MAX_LEVEL, C.Z_DEFAULT_LEVEL],
    '1,9,8,-1,9,-1', 'the limits on memory and level');
eq([C.DEFLATE, C.INFLATE, C.GZIP, C.GUNZIP, C.DEFLATERAW, C.INFLATERAW, C.UNZIP], '1,2,3,4,5,6,7', 'the kinds of stream');
eq([zlib.codes.Z_DATA_ERROR, zlib.codes[-3], zlib.codes.Z_OK, zlib.codes[1]], '-3,Z_DATA_ERROR,0,Z_STREAM_END', 'codes, both ways');
ok(Object.isFrozen(zlib.codes), 'codes are frozen');
eq([zlib.Z_BEST_COMPRESSION, Object.keys(zlib).includes('Z_BEST_COMPRESSION')], '9,false',
    'the constants are still on the module itself, out of sight');

for (const name of ['Deflate', 'Inflate', 'Gzip', 'Gunzip', 'DeflateRaw', 'InflateRaw', 'Unzip']) {
    const made = zlib[`create${name}`]();

    ok(made instanceof zlib[name], `create${name}() makes a ${name}`);
    ok(new zlib[name]() instanceof zlib[name], `and so does new ${name}()`);
    made.close();
}

if (ours) {
    // Not built: absent, so that a program asking "is there Brotli?" hears no.
    for (const name of ['brotliCompress', 'brotliDecompressSync', 'createBrotliCompress', 'createBrotliDecompress', 'BrotliCompress',
        'zstdCompress', 'zstdDecompressSync', 'createZstdCompress', 'ZstdDecompress', 'createZipArchive', 'ZipFile', 'zipFiles']) {
        eq(typeof zlib[name], 'undefined', `zlib.${name} is absent`);
    }

    eq(Object.keys(C).filter(name => /BROTLI_[A-Z]|ZSTD_[a-z]/.test(name) && !/^(BROTLI_(DE|EN)CODE|ZSTD_(DE)?COMPRESS)$/.test(name)), '',
        'and so are their parameters');
}

// --- with callbacks, and as streams --------------------------------------------

async function main() {
    for (const [deflate, inflate, Deflate, Inflate] of pairs) {
        const packed = await call(deflate, mixed);

        same(await call(inflate, packed), mixed, `${deflate} then ${inflate}, with callbacks`);

        const told = await call(inflate, packed, { info: true });

        same(told.buffer, mixed, `${inflate} with info: the buffer`);
        ok(told.engine instanceof zlib[Inflate], `${inflate} with info: the engine`);
        eq(told.engine.bytesWritten, packed.length, `${inflate} with info: how much it read`);

        same(await through(zlib[`create${Inflate}`](), [await through(zlib[`create${Deflate}`](), [mixed])]), mixed,
            `${Deflate} then ${Inflate}, as streams`);
    }

    // Many at once: each has its own stream, and the threadpool runs several.
    {
        const inputs = [];

        for (let i = 0; i < 12; i++) {
            inputs.push(Buffer.concat([words(400 + 150 * i, 20 + i), noise(300 * i, 40 + i)]));
        }

        const packed = await Promise.all(inputs.map((input, i) => call(['gzip', 'deflate', 'deflateRaw'][i % 3], input)));
        const back = await Promise.all(packed.map((stream, i) => call(['gunzip', 'inflate', 'inflateRaw'][i % 3], stream)));

        back.forEach((buffer, i) => same(buffer, inputs[i], `one of twelve at once (${i})`));
    }

    // Fed a little at a time, and asked for a little at a time.
    {
        const gz = zlib.gzipSync(mixed);

        same(await through(zlib.createGunzip({ chunkSize: 64 }), pieces(gz, 7)), mixed, 'gunzip, seven bytes at a time into 64 byte chunks');
        same(await through(zlib.createGunzip(), pieces(Buffer.from(fixtures.zlib['gzip, every header field'], 'base64'), 1)), text,
            'gunzip, a byte at a time through a header with everything in it');
        same(await through(zlib.createGunzip(), pieces(Buffer.concat([zlib.gzipSync('one'), zlib.gzipSync('two'), Buffer.alloc(3)]), 1)),
            Buffer.from('onetwo'), 'gunzip, a byte at a time through two members and padding');
        same(await through(zlib.createUnzip(), pieces(zlib.deflateSync(text), 1)), text, 'unzip, a byte at a time, of a zlib stream');
        same(await through(zlib.createInflate({ dictionary }), pieces(zlib.deflateSync(text, { dictionary }), 1)), text,
            'inflate, a byte at a time, with a dictionary');
        same(zlib.gunzipSync(await through(zlib.createGzip({ chunkSize: 64, level: 1 }), pieces(mixed, 1001))), mixed,
            'gzip, 1001 bytes at a time into 64 byte chunks');
        same(zlib.inflateRawSync(await through(zlib.createDeflateRaw({ windowBits: 9 }), pieces(mixed, 300))), mixed,
            'raw deflate with a small window, 300 bytes at a time');
    }

    // Through pipeline(), as a program compressing a response does.
    {
        const chunks = [];

        await new Promise((resolve, reject) => {
            pipeline(
                Readable.from(pieces(mixed, 4096)),
                zlib.createGzip(),
                zlib.createGunzip(),
                new Writable({
                    write(chunk, encoding, done) {
                        chunks.push(chunk);
                        done();
                    }
                }),
                err => (err ? reject(err) : resolve())
            );
        });

        same(Buffer.concat(chunks), mixed, 'a pipeline through gzip and back');
    }

    // flush(): what has been written can be read at the far end before the
    // stream is over.
    for (const [Deflate, inflate] of [['Deflate', 'inflateSync'], ['Gzip', 'gunzipSync'], ['DeflateRaw', 'inflateRawSync']]) {
        const stream = zlib[`create${Deflate}`]();
        const chunks = [];

        stream.on('data', chunk => chunks.push(chunk));
        stream.write('first, ');
        await new Promise(resolve => stream.flush(resolve));

        const soFar = Buffer.concat(chunks);

        eq(zlib[inflate](soFar, { finishFlush: C.Z_SYNC_FLUSH }), 'first, ', `${Deflate}: after a flush, what was written can be read`);
        eq(hex(soFar.subarray(-4)), '0000ffff', `${Deflate}: and it ends where a sync flush ends`);

        stream.write('second, ');
        await new Promise(resolve => stream.flush(C.Z_FULL_FLUSH, resolve));
        await new Promise(resolve => stream.flush(resolve));
        stream.end('third');
        await new Promise(resolve => stream.on('end', resolve));
        eq(zlib[inflate](Buffer.concat(chunks)), 'first, second, third', `${Deflate}: and the whole is one stream`);
        eq(stream.bytesWritten, 20, `${Deflate}: bytesWritten`);
    }

    // params(): the level changes part way, and it is still one stream.
    {
        const stream = zlib.createDeflate({ level: 9 });
        const chunks = [];

        stream.on('data', chunk => chunks.push(chunk));
        stream.write(mixed.subarray(0, 30000));
        await new Promise((resolve, reject) => stream.params(0, C.Z_DEFAULT_STRATEGY, err => (err ? reject(err) : resolve())));
        stream.write(mixed.subarray(30000, 50000));
        await new Promise((resolve, reject) => stream.params(6, C.Z_HUFFMAN_ONLY, err => (err ? reject(err) : resolve())));
        stream.end(mixed.subarray(50000));
        await new Promise(resolve => stream.on('end', resolve));

        const packed = Buffer.concat(chunks);

        same(zlib.inflateSync(packed), mixed, 'params() twice in a stream');
        ok(packed.length > 20000, 'and the part at level 0 was not compressed');
        refusedAs(() => zlib.createDeflate().params(11, 0, () => {}), 'RangeError ERR_OUT_OF_RANGE', 'params() with a level that does not exist');
    }

    // reset(): the stream starts again from nothing.
    {
        const stream = zlib.createDeflateRaw();
        const chunks = [];

        stream.on('data', chunk => chunks.push(chunk));
        stream.write('forgotten');
        await new Promise(resolve => stream.flush(resolve));
        chunks.length = 0;
        stream.reset();
        stream.end('remembered');
        await new Promise(resolve => stream.on('end', resolve));
        eq(zlib.inflateRawSync(Buffer.concat(chunks)), 'remembered', 'deflate after reset() is a new stream');

        const inflate = zlib.createInflate();
        const out = [];

        inflate.on('data', chunk => out.push(chunk));
        await new Promise(resolve => inflate.write(zlib.deflateSync('forgotten').subarray(0, 6), resolve));
        inflate.reset();
        out.length = 0;
        inflate.end(zlib.deflateSync('remembered'));
        await new Promise(resolve => inflate.on('end', resolve));
        eq(Buffer.concat(out), 'remembered', 'inflate after reset() is a new stream');
    }

    // Errors from a stream: the event, once, with zlib's code, and nothing after.
    for (const [label, stream, input, expected] of [
        ['gunzip of text', zlib.createGunzip(), [Buffer.from('this is not gzip')], 'Error Z_DATA_ERROR -3 incorrect header check'],
        ['inflate of half a stream', zlib.createInflate(), [zlib.deflateSync(text).subarray(0, 100)], 'Error Z_BUF_ERROR -5 unexpected end of file'],
        ['a checksum that is wrong, a byte at a time', zlib.createInflate(),
            pieces(Buffer.concat([zlib.deflateSync(text).subarray(0, -1), Buffer.from([0])]), 1), 'Error Z_DATA_ERROR -3 incorrect data check'],
        ['inflate without its dictionary', zlib.createInflate(), [zlib.deflateSync(text, { dictionary })], 'Error Z_NEED_DICT 2 Missing dictionary'],
        ['trailing bytes, told to refuse them', zlib.createInflate({ rejectGarbageAfterEnd: true }),
            [Buffer.concat([zlib.deflateSync(text), Buffer.from('more')])],
            'TypeError ERR_TRAILING_JUNK_AFTER_STREAM_END undefined Trailing junk found after the end of the compressed stream']
    ]) {
        let ended = false;

        stream.on('end', () => {
            ended = true;
        });

        const said = await through(stream, input).then(
            () => 'ended without an error', err => `${err.name} ${err.code} ${err.errno} ${err.message}`);

        eq(said, expected, label);
        await new Promise(resolve => setImmediate(resolve));
        ok(!ended && stream.destroyed, `${label}: the stream is destroyed and does not end`);
    }

    eq(await call('gunzip', Buffer.from('this is not gzip')).then(() => 'no error', err => `${err.code} ${err.errno} ${err.message}`),
        'Z_DATA_ERROR -3 incorrect header check', 'the same through a callback');
    eq(await call('inflate', zlib.deflateSync(Buffer.alloc(100000)), { maxOutputLength: 5000 }).then(() => 'no error', err => err.code),
        'ERR_BUFFER_TOO_LARGE', 'too much output, through a callback');

    // Closed in the middle of things.
    {
        const stream = zlib.createGzip();
        let failed = null;

        stream.on('error', err => {
            failed = err;
        });
        stream.write(mixed);
        stream.close();
        await new Promise(resolve => stream.on('close', resolve));
        eq(failed, null, 'closing a stream with a write on its way is not an error');
        eq(failure(() => stream.flush()), 'did not throw', 'and flushing it afterwards does nothing');

        let after = 'no callback';

        stream.write('more', err => {
            after = err && err.code;
        });
        await new Promise(resolve => setImmediate(resolve));
        eq(after, 'ERR_STREAM_DESTROYED', 'and writing to it is refused');
        await new Promise(resolve => zlib.createGunzip().close(resolve));
    }

    // Something large: more output than fits in a few chunks, and input that is
    // read in more than one go.
    {
        const large = Buffer.alloc(3 << 20, 'tessel ');
        const packed = await call('gzip', large, { level: 1 });

        ok(packed.length < large.length / 50, 'three megabytes of the same word compress well');
        same(await call('gunzip', packed), large, 'and come back');
    }
}

main().then(() => {
    console.log(fail === 0 ? 'ZLIB: all pass' : `ZLIB: ${fail} FAILURES`);
    process.exitCode = fail === 0 ? 0 : 1;
}, err => {
    console.log('ZLIB: threw ->', err && err.stack ? err.stack : err);
    process.exitCode = 1;
});
