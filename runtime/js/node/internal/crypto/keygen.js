// Making keys is not built here. txiki's crypto.subtle.generateKey is. Each of
// these says so when it is called (runtime/docs/omissions.md).

'use strict';

const why = 'node:crypto makes no keys yet; crypto.subtle.generateKey does';

module.exports = {
    generateKey: __native.omitted('crypto.generateKey', why),
    generateKeySync: __native.omitted('crypto.generateKeySync', why),
    generateKeyPair: __native.omitted('crypto.generateKeyPair', why),
    generateKeyPairSync: __native.omitted('crypto.generateKeyPairSync', why)
};
