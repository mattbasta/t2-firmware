// crypto.X509Certificate comes with node:crypto (runtime/docs/phase3-plan.md).

'use strict';

exports.InternalX509Certificate = class X509Certificate {
    constructor() {
        __native.omitted('crypto.X509Certificate', 'getPeerCertificate() has the same information')();
    }
};
