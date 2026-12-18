// What Node's C++ offers its own JS as internalBinding('zlib'): the handle
// behind each compression stream, and crc32. The compressing is miniz's, with
// the zlib and gzip formats around it in runtime/src/zstream.c. The shapes here
// are the ones lib/zlib.js is written against, so that file runs as it is.
//
// Brotli and zstd are not built. Their classes are here because zlib.js names
// them, and the functions that would reach them are taken off the module at the
// end of zlib.js.

'use strict';

const { ObjectFreeze, ReflectApply, Uint8Array } = primordials;

const { Buffer } = require('buffer');

const native = __native.zlib;

// zlib's own, with Node's limits and its numbers for the kinds of stream. The
// last four kinds are here because zlib.js checks a stream's kind against the
// highest of them. There is no ZLIB_VERNUM: this is not a version of zlib.
const constants = ObjectFreeze({
    __proto__: null,

    Z_NO_FLUSH: 0,
    Z_PARTIAL_FLUSH: 1,
    Z_SYNC_FLUSH: 2,
    Z_FULL_FLUSH: 3,
    Z_FINISH: 4,
    Z_BLOCK: 5,

    Z_OK: 0,
    Z_STREAM_END: 1,
    Z_NEED_DICT: 2,
    Z_ERRNO: -1,
    Z_STREAM_ERROR: -2,
    Z_DATA_ERROR: -3,
    Z_MEM_ERROR: -4,
    Z_BUF_ERROR: -5,
    Z_VERSION_ERROR: -6,

    Z_NO_COMPRESSION: 0,
    Z_BEST_SPEED: 1,
    Z_BEST_COMPRESSION: 9,
    Z_DEFAULT_COMPRESSION: -1,

    Z_FILTERED: 1,
    Z_HUFFMAN_ONLY: 2,
    Z_RLE: 3,
    Z_FIXED: 4,
    Z_DEFAULT_STRATEGY: 0,

    DEFLATE: 1,
    INFLATE: 2,
    GZIP: 3,
    GUNZIP: 4,
    DEFLATERAW: 5,
    INFLATERAW: 6,
    UNZIP: 7,
    BROTLI_DECODE: 8,
    BROTLI_ENCODE: 9,
    ZSTD_COMPRESS: 10,
    ZSTD_DECOMPRESS: 11,

    Z_MIN_WINDOWBITS: 8,
    Z_MAX_WINDOWBITS: 15,
    Z_DEFAULT_WINDOWBITS: 15,
    Z_MIN_CHUNK: 64,
    Z_MAX_CHUNK: Infinity,
    Z_DEFAULT_CHUNK: 16 * 1024,
    Z_MIN_MEMLEVEL: 1,
    Z_MAX_MEMLEVEL: 9,
    Z_DEFAULT_MEMLEVEL: 8,
    Z_MIN_LEVEL: -1,
    Z_MAX_LEVEL: 9,
    Z_DEFAULT_LEVEL: -1
});

// What Node calls each code when it reports one. The last is not zlib's: the
// native side has a number for it and Node has only the name.
const names = new Map([
    [0, 'Z_OK'],
    [1, 'Z_STREAM_END'],
    [2, 'Z_NEED_DICT'],
    [-1, 'Z_ERRNO'],
    [-2, 'Z_STREAM_ERROR'],
    [-3, 'Z_DATA_ERROR'],
    [-4, 'Z_MEM_ERROR'],
    [-5, 'Z_BUF_ERROR'],
    [-6, 'Z_VERSION_ERROR']
]);
const INCOMPLETE_FRAME = -100;

// Any view of bytes as the Uint8Array the native side takes. zlib.js has
// checked that it is a view; a write with nothing to give has none.
function bytesOf(view) {
    if (view === undefined || view === null || view instanceof Uint8Array) {
        return view;
    }

    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

class Zlib {
    #mode;
    #stream;
    #state;
    #written;

    constructor(mode) {
        this.#mode = mode;
    }

    // memLevel is how much memory zlib may spend on a compressor. miniz has one
    // size, fixed when it is built.
    init(windowBits, level, memLevel, strategy, writeState, processCallback, dictionary, rejectGarbageAfterEnd) {
        const stream = native.stream(this.#mode, windowBits, level, strategy, bytesOf(dictionary),
            rejectGarbageAfterEnd === true);

        this.#stream = stream;
        this.#state = writeState;

        // Entered from the loop with nothing of the program's on the stack: what
        // its callback throws is an uncaught exception, and its ticks and promise
        // jobs are run before the loop goes on. It answers for the stream the
        // write was given to, which init() again will have replaced.
        this.#written = code => {
            try {
                if (this.#settle(stream, writeState, code)) {
                    ReflectApply(processCallback, this, []);
                }
            } catch (err) {
                __native.handleUncaught(err);
            }

            __native.afterCallback();
        };
    }

    // Reports an error as Node's C++ does, to the onerror that zlib.js put on
    // this object, or leaves what remains of the two buffers where zlib.js
    // looks for it.
    #settle(stream, state, code) {
        const message = stream.message;

        if (message !== undefined) {
            if (code === INCOMPLETE_FRAME) {
                this.onerror(message, constants.Z_STREAM_ERROR, 'ERR_ZLIB_INCOMPLETE_FRAME');
            } else {
                this.onerror(message, code, names.get(code));
            }

            return false;
        }

        if (state) {
            state[0] = stream.availOut;
            state[1] = stream.availIn;
        }

        return true;
    }

    // On the threadpool, with processCallback called when it is done.
    write(flush, input, inOffset, inLength, out, outOffset, outLength) {
        this.#stream.write(flush, bytesOf(input), inOffset, inLength, out, outOffset, outLength, this.#written);
    }

    writeSync(flush, input, inOffset, inLength, out, outOffset, outLength) {
        const stream = this.#stream;

        this.#settle(stream, this.#state, stream.write(flush, bytesOf(input), inOffset, inLength, out, outOffset, outLength));
    }

    params(level, strategy) {
        const stream = this.#stream;

        this.#settle(stream, this.#state, stream.params(level, strategy));
    }

    reset() {
        const stream = this.#stream;

        this.#settle(stream, this.#state, stream.reset());
    }

    close() {
        this.#stream?.close();
    }
}

function unbuilt(name, why) {
    const refuse = __native.omitted(`zlib ${name}`, why);

    return class {
        constructor() {
            refuse();
        }
    };
}

function crc32(data, value) {
    return native.crc32(typeof data === 'string' ? Buffer.from(data, 'utf8') : bytesOf(data), value);
}

module.exports = {
    BrotliDecoder: unbuilt('Brotli decompression', 'there is no Brotli library in this build'),
    BrotliEncoder: unbuilt('Brotli compression', 'there is no Brotli library in this build'),
    Zlib,
    ZstdCompress: unbuilt('zstd compression', 'there is no zstd library in this build'),
    ZstdDecompress: unbuilt('zstd decompression', 'there is no zstd library in this build'),
    constants,
    crc32
};
