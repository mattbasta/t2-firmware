// The constants of OpenSSL's that name something we have. Programs pass the
// SSL_OP_ ones as secureOptions, and look them up in require('constants') or
// crypto.constants. The values are OpenSSL's; what an option does here is in
// internal/tls/context.js, and one that asks for what is always so is accepted.

'use strict';

module.exports = {
    SSL_OP_ALL: 0x80000850,
    SSL_OP_CIPHER_SERVER_PREFERENCE: 0x400000,
    SSL_OP_LEGACY_SERVER_CONNECT: 0x4,
    SSL_OP_NO_COMPRESSION: 0x20000,
    SSL_OP_NO_RENEGOTIATION: 0x40000000,
    SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION: 0x10000,
    SSL_OP_NO_SSLv2: 0,
    SSL_OP_NO_SSLv3: 0x2000000,
    SSL_OP_NO_TICKET: 0x4000,
    SSL_OP_NO_TLSv1: 0x4000000,
    SSL_OP_NO_TLSv1_1: 0x10000000,
    SSL_OP_NO_TLSv1_2: 0x8000000,
    SSL_OP_NO_TLSv1_3: 0x20000000,
    SSL_OP_PRIORITIZE_CHACHA: 0x200000,
    SSL_OP_SINGLE_DH_USE: 0,
    SSL_OP_SINGLE_ECDH_USE: 0,

    TLS1_VERSION: 0x301,
    TLS1_1_VERSION: 0x302,
    TLS1_2_VERSION: 0x303,
    TLS1_3_VERSION: 0x304
};
