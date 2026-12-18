// crypto.webcrypto, crypto.subtle and crypto.getRandomValues are the global
// crypto object's, which is txiki's.

'use strict';

module.exports = { crypto: globalThis.crypto };
