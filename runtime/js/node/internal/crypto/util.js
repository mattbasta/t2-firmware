// What Node's lib/internal/crypto/util.js gives the files beside it, as far as
// they use it here. Node's own is 1,300 lines, most of it for WebCrypto, and
// every program that hashes anything would load it. The checks below are
// written to match Node's: the same arguments are accepted and the same errors
// thrown.

'use strict';

const {
    ArrayBufferIsView,
    ArrayBufferPrototypeGetByteLength,
    DataViewPrototypeGetBuffer,
    DataViewPrototypeGetByteLength,
    DataViewPrototypeGetByteOffset,
    TypedArrayPrototypeGetBuffer,
    TypedArrayPrototypeGetByteLength,
    TypedArrayPrototypeGetByteOffset
} = primordials;

const { Buffer } = require('buffer');
const {
    codes: {
        ERR_CRYPTO_CUSTOM_ENGINE_NOT_SUPPORTED,
        ERR_INVALID_ARG_TYPE
    },
    hideStackFrames
} = require('internal/errors');
const { cachedResult, filterDuplicateStrings, lazyDOMException } = require('internal/util');
const { isAnyArrayBuffer, isArrayBufferView, isDataView } = require('internal/util/types');
const { validateNumber, validateString } = require('internal/validators');

// Strings were taken as bytes before encodings were asked for, and still are.
function toBuf(value, encoding) {
    return typeof value === 'string' ? Buffer.from(value, encoding === 'buffer' ? 'utf8' : encoding) : value;
}

const getArrayBufferOrView = hideStackFrames((buffer, name, encoding) => {
    if (isAnyArrayBuffer(buffer)) {
        return buffer;
    }

    if (typeof buffer === 'string') {
        return toBuf(buffer, encoding);
    }

    if (!isArrayBufferView(buffer)) {
        throw new ERR_INVALID_ARG_TYPE.HideStackFramesError(
            name, ['string', 'ArrayBuffer', 'Buffer', 'TypedArray', 'DataView'], buffer);
    }

    return buffer;
});

const validateByteSource = hideStackFrames((value, name) => {
    value = toBuf(value);

    if (isAnyArrayBuffer(value) || isArrayBufferView(value)) {
        return value;
    }

    throw new ERR_INVALID_ARG_TYPE.HideStackFramesError(
        name, ['string', 'ArrayBuffer', 'TypedArray', 'DataView', 'Buffer'], value);
});

// Where the bytes are is asked of the object's own slots, never of its
// properties: `byteLength` and `buffer` can be redefined on a buffer by whoever
// holds it, and a length that lies must not decide how much is read or written.
// A detached buffer has no bytes, and its slots say so.
const sharedByteLength = Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength').get;

// Each kind of buffer answers only its own getter.
function bufferByteLength(buffer) {
    try {
        return ArrayBufferPrototypeGetByteLength(buffer);
    } catch {
        return Reflect.apply(sharedByteLength, buffer, []);
    }
}

function getBufferSourceBytes(source) {
    const length = getBufferSourceByteLength(source);

    // A detached buffer among them, which there can be no view of.
    if (length === 0) {
        return new Uint8Array(0);
    }

    if (!ArrayBufferIsView(source)) {
        return new Uint8Array(source, 0, length);
    }

    if (isDataView(source)) {
        return new Uint8Array(DataViewPrototypeGetBuffer(source), DataViewPrototypeGetByteOffset(source), length);
    }

    return new Uint8Array(TypedArrayPrototypeGetBuffer(source), TypedArrayPrototypeGetByteOffset(source), length);
}

function getBufferSourceByteLength(source) {
    if (!ArrayBufferIsView(source)) {
        return bufferByteLength(source);
    }

    return isDataView(source) ? DataViewPrototypeGetByteLength(source) : TypedArrayPrototypeGetByteLength(source);
}

function validateMaxBufferLength(data, name, max = 2 ** 31 - 1) {
    if (getBufferSourceByteLength(data) > max) {
        throw lazyDOMException(`${name} must be at most ${max} bytes`, 'OperationError');
    }
}

function getStringOption(options, key) {
    const value = options?.[key];

    if (value != null) {
        validateString(value, `options.${key}`);
    }

    return value ?? undefined;
}

function setEngine(id, flags) {
    validateString(id, 'id');

    if (flags) {
        validateNumber(flags, 'flags');
    }

    throw new ERR_CRYPTO_CUSTOM_ENGINE_NOT_SUPPORTED();
}

const webCrypto = __native.omitted('crypto.subtle through node:crypto', 'the global crypto.subtle is the one there is');

module.exports = {
    kHandle: Symbol('kHandle'),
    toBuf,
    getArrayBufferOrView,
    getBufferSourceByteLength,
    getBufferSourceBytes,
    getOptionalByteLength: value => (value === undefined ? 0 : TypedArrayPrototypeGetByteLength(value)),
    getStringOption,
    validateByteSource,
    validateMaxBufferLength,

    // Node looks digests up by number once it has seen their names. Nothing here
    // is slow enough to want that.
    getCachedHashId: () => -1,
    getHashCache: () => undefined,

    getHashes: cachedResult(() => filterDuplicateStrings(require('internal/crypto/binding').getHashes())),
    getCiphers: () => [],
    getCurves: () => [],
    getMacs: () => ['hmac'],
    setEngine,
    secureHeapUsed: () => ({ total: 0, used: 0, utilization: 0, min: 0 }),

    jobPromise: webCrypto,
    normalizeHashName: webCrypto,
    validateAlgorithm: webCrypto
};
