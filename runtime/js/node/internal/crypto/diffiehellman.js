// Key agreement is not built here. txiki's crypto.subtle has ECDH. Each of
// these says so when it is called (runtime/docs/omissions.md).

'use strict';

const why = 'node:crypto has no key agreement yet; crypto.subtle has ECDH';

module.exports = {
    DiffieHellman: __native.omitted('crypto.createDiffieHellman', why),
    DiffieHellmanGroup: __native.omitted('crypto.createDiffieHellmanGroup', why),
    ECDH: __native.omitted('crypto.createECDH', why),
    diffieHellman: __native.omitted('crypto.diffieHellman', why)
};
