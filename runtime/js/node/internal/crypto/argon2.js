// Argon2 is not built: mbedTLS has none. Each of these says so when it is
// called (runtime/docs/omissions.md).

'use strict';

const why = 'mbedTLS has no Argon2';

module.exports = {
    argon2: __native.omitted('crypto.argon2', why),
    argon2Sync: __native.omitted('crypto.argon2Sync', why)
};
