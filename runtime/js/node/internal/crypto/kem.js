// Key encapsulation is not built: mbedTLS has none. Each of these says so when
// it is called (runtime/docs/omissions.md).

'use strict';

const why = 'mbedTLS has no key encapsulation';

module.exports = {
    encapsulate: __native.omitted('crypto.encapsulate', why),
    decapsulate: __native.omitted('crypto.decapsulate', why)
};
