// Keys as objects are not built: a key here is its bytes. What the files beside
// this one need of Node's lib/internal/crypto/keys.js is the check that a secret
// is something bytes can be had from.

'use strict';

const { codes: { ERR_INVALID_ARG_TYPE } } = require('internal/errors');
const { getArrayBufferOrView } = require('internal/crypto/util');
const { isAnyArrayBuffer, isArrayBufferView } = require('internal/util/types');

const why = 'keys are bytes or PEM text here, not objects';

function prepareSecretKey(key, encoding) {
    if (typeof key !== 'string' && !isArrayBufferView(key) && !isAnyArrayBuffer(key)) {
        throw new ERR_INVALID_ARG_TYPE('key', ['ArrayBuffer', 'Buffer', 'TypedArray', 'DataView', 'string'], key);
    }

    return getArrayBufferOrView(key, 'key', encoding);
}

module.exports = {
    prepareSecretKey,
    isKeyObject: () => false,
    getCryptoKeyHandle: __native.omitted('CryptoKey as a key', why),
    KeyObject: __native.omitted('crypto.KeyObject', why),
    createSecretKey: __native.omitted('crypto.createSecretKey', why),
    createPublicKey: __native.omitted('crypto.createPublicKey', why),
    createPrivateKey: __native.omitted('crypto.createPrivateKey', why),
    parsePKCS12: __native.omitted('crypto.parsePKCS12', 'PFX and PKCS#12 files are not supported')
};
