// Ciphers are not built here. txiki's crypto.subtle has AES and RSA-OAEP. Each
// of these says so when it is called (runtime/docs/omissions.md).

'use strict';

const why = 'node:crypto has no ciphers yet; crypto.subtle encrypts and decrypts';

module.exports = {
    Cipheriv: __native.omitted('crypto.createCipheriv', why),
    Decipheriv: __native.omitted('crypto.createDecipheriv', why),
    privateDecrypt: __native.omitted('crypto.privateDecrypt', why),
    privateEncrypt: __native.omitted('crypto.privateEncrypt', why),
    publicDecrypt: __native.omitted('crypto.publicDecrypt', why),
    publicEncrypt: __native.omitted('crypto.publicEncrypt', why),
    getCipherInfo: __native.omitted('crypto.getCipherInfo', why)
};
