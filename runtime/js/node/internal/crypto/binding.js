// What Node's C++ offers its own JS as internalBinding('crypto'), as far as
// node:crypto goes: digests, HMAC, random bytes, PBKDF2 and HKDF, over mbedTLS
// (runtime/src/crypto.c). The shapes are the ones lib/internal/crypto/*.js is
// written against, so those files run unedited. What TLS keeps in the same
// binding is in internal/tls/context.js and is added at the end.

'use strict';

const Uint8ArrayPrototypeToHex = Function.prototype.call.bind(Uint8Array.prototype.toHex);

const { Buffer } = require('buffer');
const {
    codes: {
        ERR_CRYPTO_INVALID_DIGEST,
        ERR_CRYPTO_INVALID_KEYLEN,
        ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH
    }
} = require('internal/errors');
const { getBufferSourceBytes } = require('internal/crypto/util');

const native = __native.crypto;

// The digests mbedTLS is built with, by OpenSSL's plainest name for each.
const digests = new Map([
    ['md5', 'MD5'],
    ['sha1', 'SHA1'],
    ['dss1', 'SHA1'], // what DSA signed with, and so SHA-1's other name
    ['sha224', 'SHA224'],
    ['sha256', 'SHA256'],
    ['sha384', 'SHA384'],
    ['sha512', 'SHA512'],
    ['sha3-224', 'SHA3-224'],
    ['sha3-256', 'SHA3-256'],
    ['sha3-384', 'SHA3-384'],
    ['sha3-512', 'SHA3-512']
]);

// OpenSSL answers to a name in any case, and to several names for each digest:
// SHA-256, SHA2-256, RSA-SHA256 and sha256WithRSAEncryption are all sha256. A
// program asks for the same few over and over, so what they came to is kept.
const asked = new Map();

function digestOf(name) {
    let digest = asked.get(name);

    if (digest === undefined) {
        digest = digests.get(`${name}`.toLowerCase()
            .replace(/^rsa-|^ssl3-/, '')
            .replace(/withrsaencryption$/, '')
            .replace(/^sha2?-(?=\d+$)/, 'sha'));

        if (digest !== undefined && typeof name === 'string' && asked.size < 64) {
            asked.set(name, digest);
        }
    }

    return digest;
}

function getHashes() {
    const names = [];

    for (const name of digests.keys()) {
        if (name === 'dss1') {
            continue;
        }

        names.push(name, `RSA-${name.toUpperCase()}`);

        if (!name.startsWith('sha3')) {
            names.push(`${name}WithRSAEncryption`);
        }
    }

    return names;
}

// Whatever holds bytes, as the Uint8Array the native side takes.
function bytesOf(data, encoding) {
    if (typeof data === 'string') {
        // A name that is not an encoding means utf8, as it does to Node's C++.
        return Buffer.from(data, Buffer.isEncoding(encoding) ? encoding : 'utf8');
    }

    // Always a view made here, of a stated length, even of what is a Uint8Array
    // already. One made without a length follows its buffer when that is
    // resized, and this engine tells native code the size such a view began with
    // (own.h, t2_bytes).
    return getBufferSourceBytes(data);
}

// A name that is not an encoding gets the bytes, as it does from Node.
function encoded(bytes, encoding) {
    if (encoding === 'hex') {
        return Uint8ArrayPrototypeToHex(bytes);
    }

    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    return encoding && encoding !== 'buffer' && Buffer.isEncoding(encoding) ? buffer.toString(encoding) : buffer;
}

// OpenSSL keeps a digest once it has been taken and hands it out again, which
// a Hash that was used as a stream and then asked for digest() relies on.
class Digest {
    #state;
    #digest;

    start(state) {
        this.#state = state;
    }

    get state() {
        return this.#state;
    }

    update(data, encoding) {
        if (this.#digest) {
            return false;
        }

        this.#state.update(bytesOf(data, encoding));

        return true;
    }

    digest(encoding) {
        return encoded(this.#digest ??= this.#state.digest(), encoding);
    }
}

class Hash extends Digest {
    constructor(algorithm, outputLength) {
        super();

        if (algorithm instanceof Hash) {
            this.start(algorithm.state.copy());

            return;
        }

        const name = digestOf(algorithm);

        if (!name) {
            throw new Error('Digest method not supported');
        }

        // Only SHAKE has a length to choose, and mbedTLS has no SHAKE.
        if (outputLength !== undefined && outputLength !== native.digestSize(name)) {
            throw Object.assign(new Error('error:030000B2:digital envelope routines::not XOF or invalid length'),
                { code: 'ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH' });
        }

        this.start(native.hash(name));
    }
}

class Hmac extends Digest {
    init(algorithm, key) {
        const name = digestOf(algorithm);

        if (!name) {
            throw new ERR_CRYPTO_INVALID_DIGEST(algorithm);
        }

        this.start(native.hash(name, bytesOf(key)));
    }
}

function oneShotDigest(algorithm, id, cache, input, outputEncoding, encodingId, outputLength) {
    const name = digestOf(algorithm);

    if (!name) {
        throw new Error(`Digest method ${algorithm} is not supported`);
    }

    if (outputLength !== undefined && outputLength !== native.digestSize(name)) {
        throw new Error(`Output length ${outputLength} is invalid for ${algorithm}, which does not support XOF`);
    }

    return encoded(native.digest(name, bytesOf(input)), outputEncoding);
}

const kCryptoJobAsync = 0;
const kCryptoJobSync = 1;
const kCryptoJobWebCrypto = 2;

// A piece of work that Node hands to its threadpool unless it was asked for the
// answer at once. Here only PBKDF2 is slow enough to leave the loop for; the rest
// is done on the spot and reported later, which the caller cannot tell apart.
class Job {
    #mode;
    #work;

    constructor(mode, work) {
        this.#mode = mode;
        this.#work = work;
    }

    get sync() {
        return this.#mode === kCryptoJobSync;
    }

    run() {
        let result;
        let error;

        try {
            result = this.#work();
        } catch (err) {
            error = err;
        }

        if (this.sync) {
            return [error, result];
        }

        setImmediate(() => this.ondone(error, result));
    }
}

function fill(buffer, offset, size) {
    native.random(getBufferSourceBytes(buffer).subarray(offset, offset + size));
}

class RandomBytesJob extends Job {
    constructor(mode, buffer, offset, size) {
        super(mode, () => fill(buffer, offset, size));
    }
}

class PBKDF2Job extends Job {
    #name;
    #args;

    constructor(mode, password, salt, iterations, length, digest) {
        super(mode);

        this.#name = digestOf(digest);
        this.#args = [bytesOf(password), bytesOf(salt), iterations, length];

        if (!this.#name) {
            throw new ERR_CRYPTO_INVALID_DIGEST(digest);
        }
    }

    run() {
        // OpenSSL 3 will not derive a key of no bytes, so Node will not.
        const refused = this.#args[3] === 0 ? new Error('PBKDF2 derivation failed') : undefined;

        if (this.sync) {
            try {
                return refused ? [refused] : [undefined, native.pbkdf2(this.#name, ...this.#args).buffer];
            } catch (err) {
                return [err];
            }
        }

        if (refused) {
            setImmediate(() => this.ondone(refused));

            return;
        }

        // Entered from the loop with nothing of the program's on the stack: what
        // its callback throws is an uncaught exception, and its ticks and promise
        // jobs are run before the loop goes on.
        native.pbkdf2(this.#name, ...this.#args, (failed, bytes) => {
            try {
                this.ondone(failed === undefined ? undefined : new Error('PBKDF2 derivation failed'), bytes?.buffer);
            } catch (err) {
                __native.handleUncaught(err);
            }

            __native.afterCallback();
        });
    }
}

class HKDFJob extends Job {
    constructor(mode, hash, key, salt, info, length) {
        const name = digestOf(hash);

        super(mode, () => {
            if (length === 0) {
                throw new Error('HKDF derivation failed');
            }

            return native.hkdf(name, bytesOf(key), bytesOf(salt), bytesOf(info), length).buffer;
        });

        if (!name) {
            throw new ERR_CRYPTO_INVALID_DIGEST(hash);
        }

        // RFC 5869: no more than 255 blocks of output.
        if (length > 255 * native.digestSize(name)) {
            throw new ERR_CRYPTO_INVALID_KEYLEN();
        }
    }
}

function timingSafeEqual(a, b) {
    for (const [name, value] of [['buf1', a], ['buf2', b]]) {
        if (!ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)) {
            throw Object.assign(new TypeError(
                `The "${name}" argument must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView.`),
            { code: 'ERR_INVALID_ARG_TYPE' });
        }
    }

    a = getBufferSourceBytes(a);
    b = getBufferSourceBytes(b);

    if (a.length !== b.length) {
        throw new ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH();
    }

    return native.equal(a, b);
}

module.exports = {
    Hash,
    Hmac,
    oneShotDigest,
    getHashes,

    kCryptoJobAsync,
    kCryptoJobSync,
    kCryptoJobWebCrypto,
    RandomBytesJob,
    PBKDF2Job,
    HKDFJob,
    RandomPrimeJob: __native.omitted('crypto.generatePrime', 'prime numbers are not built yet'),
    CheckPrimeJob: __native.omitted('crypto.checkPrime', 'prime numbers are not built yet'),

    randomFillSync: fill,
    secureBuffer: size => new Uint8Array(size),
    timingSafeEqual,

    getFipsCrypto: () => 0,
    setFipsCrypto(on) {
        if (on) {
            throw new Error('FIPS mode is not supported by this runtime');
        }
    }
};

// TLS's part of the binding, which is not loaded until something asks for it.
for (const name of ['SecureContext', 'getBundledRootCertificates', 'getCertificateCompressionAlgorithms',
    'getExtraCACertificates', 'getSSLCiphers', 'getSystemCACertificates', 'getUserRootCertificates',
    'parseCertificate', 'resetRootCertStore', 'startLoadingCertificatesOffThread']) {
    Object.defineProperty(module.exports, name, {
        enumerable: true,
        get: () => require('internal/tls/context')[name]
    });
}
