// node:constants — the legacy flat constant table.
//
// Deprecated in Node 6 (DEP0008) and still shipped in Node 26, because a decade
// of packages import it; graceful-fs is the one that made it necessary here.
// Node's version is the union of os.constants and fs.constants in one flat
// object, which is what runtime/src/constants.c produces — read from the
// target's headers, since errno numbers differ between platforms — with
// crypto's, because this is where a program from the year of POODLE looked for
// SSL_OP_NO_SSLv3.

'use strict';

module.exports = { ...__native.constants, ...require('internal/crypto/constants') };
