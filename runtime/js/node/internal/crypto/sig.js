// Signatures are not built here. txiki's crypto.subtle has ECDSA and RSA. Each
// of these says so when it is called (runtime/docs/omissions.md).

'use strict';

const why = 'node:crypto has no signatures yet; crypto.subtle signs and verifies';

module.exports = {
    Sign: __native.omitted('crypto.createSign', why),
    Verify: __native.omitted('crypto.createVerify', why),
    signOneShot: __native.omitted('crypto.sign', why),
    verifyOneShot: __native.omitted('crypto.verify', why)
};
