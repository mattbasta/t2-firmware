// crypto.Certificate reads SPKAC, which Netscape's <keygen> made and nothing
// makes now. Not built.

'use strict';

const spkac = __native.omitted('crypto.Certificate', 'SPKAC is not built');

function Certificate() {
    if (!(this instanceof Certificate)) {
        return new Certificate();
    }
}

Certificate.exportChallenge = Certificate.prototype.exportChallenge = spkac;
Certificate.exportPublicKey = Certificate.prototype.exportPublicKey = spkac;
Certificate.verifySpkac = Certificate.prototype.verifySpkac = spkac;

module.exports = Certificate;
