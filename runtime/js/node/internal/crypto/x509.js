// crypto.X509Certificate is not built. tls's getPeerCertificate() has the same
// information.

'use strict';

const X509Certificate = __native.omitted('crypto.X509Certificate', 'getPeerCertificate() has the same information');

module.exports = { X509Certificate, InternalX509Certificate: X509Certificate };
