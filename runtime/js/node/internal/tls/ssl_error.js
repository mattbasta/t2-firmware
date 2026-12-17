// mbedTLS's errors, as the ones OpenSSL would have given.
//
// Programs compare err.code, and people search for the messages, so they are
// Node's: ERR_SSL_, or ERR_OSSL_ for the ones that are not about a connection,
// and OpenSSL's reason in capitals. mbedTLS's own number is in the message too,
// because several of its errors can become the same one of OpenSSL's.

'use strict';

// What the other side can say is wrong, by number.
const alerts = {
    10: 'ssl/tls alert unexpected message',
    20: 'ssl/tls alert bad record mac',
    22: 'tlsv1 alert record overflow',
    40: 'ssl/tls alert handshake failure',
    42: 'ssl/tls alert bad certificate',
    43: 'ssl/tls alert unsupported certificate',
    44: 'ssl/tls alert certificate revoked',
    45: 'ssl/tls alert certificate expired',
    46: 'ssl/tls alert certificate unknown',
    47: 'ssl/tls alert illegal parameter',
    48: 'tlsv1 alert unknown ca',
    49: 'tlsv1 alert access denied',
    50: 'tlsv1 alert decode error',
    51: 'tlsv1 alert decrypt error',
    70: 'tlsv1 alert protocol version',
    71: 'tlsv1 alert insufficient security',
    80: 'tlsv1 alert internal error',
    86: 'tlsv1 alert inappropriate fallback',
    90: 'tlsv1 alert user cancelled',
    100: 'tlsv1 alert no renegotiation',
    109: 'tlsv13 alert missing extension',
    110: 'tlsv1 unsupported extension',
    112: 'tlsv1 unrecognized name',
    113: 'tlsv1 bad certificate status response',
    115: 'tlsv1 alert unknown psk identity',
    116: 'tlsv13 alert certificate required',
    120: 'tlsv1 alert no application protocol'
};

// What is wrong as we see it. MBEDTLS_ERR_SSL_*, by number.
const reasons = {
    0x6600: 'bad extension', // ILLEGAL_PARAMETER
    0x6E00: 'no shared cipher', // HANDSHAKE_FAILURE
    0x6E80: 'unsupported protocol', // BAD_PROTOCOL_VERSION
    0x7180: 'decryption failed or bad record mac', // INVALID_MAC
    0x7200: 'wrong version number', // INVALID_RECORD
    0x7300: 'bad length', // DECODE_ERROR
    0x7480: 'peer did not return a certificate', // NO_CLIENT_CERTIFICATE
    0x7500: 'unsupported extension', // UNSUPPORTED_EXTENSION
    0x7580: 'no application protocol', // NO_APPLICATION_PROTOCOL
    0x7600: 'no suitable signature algorithm', // PRIVATE_KEY_REQUIRED
    0x7700: 'unexpected message', // UNEXPECTED_MESSAGE
    0x7800: 'unknown alert type', // UNRECOGNIZED_NAME
    0x7A00: 'bad certificate', // BAD_CERTIFICATE
    0x7F00: 'malloc failure' // ALLOC_FAILED
};

const FATAL_ALERT = -0x7780;
const INVALID_SIGNATURES = new Set([-0x4E00, -0x4380, -0x4280, -0x4100]);

function opensslError(library, prefix, reason, message) {
    return Object.assign(new Error(message), {
        library,
        reason,
        code: prefix + reason.toUpperCase().replaceAll(' ', '_')
    });
}

function sslError(reason, detail) {
    return opensslError('SSL routines', 'ERR_SSL_', reason,
        `error:SSL routines::${reason}${detail ? ` (${detail})` : ''}`);
}

// `alert` is what session.alert() says.
function fromMbedtls(number, alert) {
    const hex = `mbedTLS -0x${(-number).toString(16).toUpperCase()}`;

    if (number === FATAL_ALERT) {
        return sslError(alerts[alert] ?? 'unknown alert type', `alert number ${alert}`);
    }

    return sslError(reasons[-number] ?? (INVALID_SIGNATURES.has(number) ? 'bad signature' : 'internal error'), hex);
}

// For a certificate or key that could not be used.
function credentialError(number, what) {
    const hex = `mbedTLS -0x${(-number).toString(16).toUpperCase()}`;

    switch (number) {
    case -0x3F00: // PK_TYPE_MISMATCH
        return opensslError('x509 certificate routines', 'ERR_OSSL_X509_', 'key values mismatch',
            'error:05800074:x509 certificate routines::key values mismatch');
    case -0x3B80: // PK_PASSWORD_MISMATCH
    case -0x3C00: // PK_PASSWORD_REQUIRED
        return opensslError('Provider routines', 'ERR_OSSL_', 'bad decrypt',
            'error:1C800064:Provider routines::bad decrypt');
    }

    if (what === 'certificate') {
        return opensslError('PEM routines', 'ERR_OSSL_PEM_', 'no start line',
            `error:0480006C:PEM routines::no start line (${hex})`);
    }

    return opensslError('DECODER routines', 'ERR_OSSL_', 'unsupported',
        `error:1E08010C:DECODER routines::unsupported (${hex})`);
}

// --- certificates that do not verify -----------------------------------------

const verifyMessages = {
    CA_MD_TOO_WEAK: 'CA signature digest algorithm too weak',
    CERT_HAS_EXPIRED: 'certificate has expired',
    CERT_NOT_YET_VALID: 'certificate is not yet valid',
    CERT_REVOKED: 'certificate revoked',
    CERT_UNTRUSTED: 'certificate not trusted',
    CRL_HAS_EXPIRED: 'CRL has expired',
    CRL_NOT_YET_VALID: 'CRL is not yet valid',
    CRL_SIGNATURE_FAILURE: 'CRL signature failure',
    DEPTH_ZERO_SELF_SIGNED_CERT: 'self-signed certificate',
    EE_KEY_TOO_SMALL: 'EE certificate key too weak',
    INVALID_PURPOSE: 'unsuitable certificate purpose',
    SELF_SIGNED_CERT_IN_CHAIN: 'self-signed certificate in certificate chain',
    UNABLE_TO_GET_CRL: 'unable to get certificate CRL',
    UNABLE_TO_GET_ISSUER_CERT: 'unable to get issuer certificate',
    UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'unable to get local issuer certificate',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'unable to verify the first certificate'
};

// MBEDTLS_X509_BADCERT_* and BADCRL_*, in the order they are reported in when
// there is more than one. Trust is worked out from the shape of the chain.
const NOT_TRUSTED = 0x08;
const CN_MISMATCH = 0x04;
const NO_CRL = 0x40000000; // these two are T2_TLS_*, our own
const NO_ROOT = 0x20000000;
const flagCodes = [
    [0x01, 'CERT_HAS_EXPIRED'],
    [0x200, 'CERT_NOT_YET_VALID'],
    [NOT_TRUSTED, null],
    [NO_ROOT, 'UNABLE_TO_GET_ISSUER_CERT'],
    [0x02, 'CERT_REVOKED'],
    [NO_CRL, 'UNABLE_TO_GET_CRL'],
    [0x10, 'CRL_SIGNATURE_FAILURE'],
    [0x20, 'CRL_HAS_EXPIRED'],
    [0x400, 'CRL_NOT_YET_VALID'],
    [0x800 | 0x1000 | 0x2000, 'INVALID_PURPOSE'],
    [0x4000 | 0x8000, 'CA_MD_TOO_WEAK'],
    [0x10000, 'EE_KEY_TOO_SMALL']
];

function untrusted(chain) {
    const last = chain.at(-1);

    if (chain.length === 1) {
        return last[1] ? 'DEPTH_ZERO_SELF_SIGNED_CERT' : 'UNABLE_TO_VERIFY_LEAF_SIGNATURE';
    }

    return last?.[1] ? 'SELF_SIGNED_CERT_IN_CHAIN' : 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY';
}

// The code for what session.problems() says, or null when that is nothing.
// Anything there is no name for is still a certificate not to be trusted.
function verifyCode([overall, ...chain]) {
    let flags = overall;

    for (const [each] of chain) {
        flags |= each;
    }

    // Names are checked by tls.checkServerIdentity, which can be replaced, and
    // mbedTLS's opinion would get in its way.
    flags &= ~CN_MISMATCH;

    if (flags === 0) {
        return null;
    }

    // All ones: there was no session to ask about.
    if (overall === 0xffffffff) {
        return 'CERT_UNTRUSTED';
    }

    for (const [mask, code] of flagCodes) {
        if (flags & mask) {
            return code ?? untrusted(chain);
        }
    }

    return 'CERT_UNTRUSTED';
}

function verifyError(code) {
    return Object.assign(new Error(verifyMessages[code] ?? 'certificate not trusted'), { code });
}

module.exports = { credentialError, fromMbedtls, sslError, verifyCode, verifyError };
