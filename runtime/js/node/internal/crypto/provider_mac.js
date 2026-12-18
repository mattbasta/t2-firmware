// crypto.createMac is not built. crypto.createHmac is. Each of these says so
// when it is called (runtime/docs/omissions.md).

'use strict';

const why = 'crypto.createHmac is the one that is built';

module.exports = {
    Mac: __native.omitted('crypto.createMac', why)
};
