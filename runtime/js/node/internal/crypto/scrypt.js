// scrypt is not built: mbedTLS has none. PBKDF2 is there. Each of these says so
// when it is called (runtime/docs/omissions.md).

'use strict';

const why = 'mbedTLS has no scrypt; crypto.pbkdf2 is built';

module.exports = {
    scrypt: __native.omitted('crypto.scrypt', why),
    scryptSync: __native.omitted('crypto.scryptSync', why)
};
