// What Node's C++ offers its own JS as internalBinding('crypto'), as far as
// node:tls needs it: SecureContext, and the lists of certificates and ciphers.
//
// A SecureContext collects what its methods are told, and turns it into
// something mbedTLS can use. The certificates and keys are in a native context,
// which the connections share; the rest is looked up when one is made.

'use strict';

const { codes: { ERR_TLS_INVALID_PROTOCOL_METHOD } } = require('internal/errors');
const {
    cipherNames, parseCipherList, parseCipherSuites, parseGroups, parseSignatureAlgorithms
} = require('internal/tls/ciphers');
const { credentialError } = require('internal/tls/ssl_error');
const { parseCertificate } = require('internal/tls/certificate');
const {
    SSL_OP_CIPHER_SERVER_PREFERENCE, SSL_OP_NO_TICKET, SSL_OP_NO_TLSv1_2, SSL_OP_NO_TLSv1_3,
    TLS1_VERSION, TLS1_1_VERSION, TLS1_2_VERSION, TLS1_3_VERSION
} = require('internal/crypto/constants');

const binding = __native.tls;

// OpenSSL's for TLS.
const DEFAULT_TIMEOUT = 2 * 60 * 60;

// secureProtocol, the old way to choose a version. 'TLS_method' and the like
// leave it to minVersion and maxVersion.
const methodVersions = { TLSv1: TLS1_VERSION, TLSv1_1: TLS1_1_VERSION, TLSv1_2: TLS1_2_VERSION };

function methodRange(method, min, max) {
    const [, name] = /^(\w+?)_(?:(?:client|server)_)?method$/.exec(method) ?? [];

    if (name === 'SSLv2' || name === 'SSLv3') {
        throw new ERR_TLS_INVALID_PROTOCOL_METHOD(`${name} methods disabled`);
    }

    if (name === 'TLS' || name === 'SSLv23') {
        return [min, max];
    }

    if (!Object.hasOwn(methodVersions, name ?? '')) {
        throw new ERR_TLS_INVALID_PROTOCOL_METHOD(`Unknown method: ${method}`);
    }

    return [methodVersions[name], methodVersions[name]];
}

const asBytes = value => (typeof value === 'string'
    ? Buffer.from(value)
    : Buffer.from(value.buffer, value.byteOffset, value.byteLength));

// mbedTLS knows one of the names that a certificate in PEM goes by.
function certificateBytes(value) {
    const bytes = asBytes(value);

    return bytes.includes('-----BEGIN TRUSTED CERT') || bytes.includes('-----BEGIN X509 CERT')
        ? Buffer.from(bytes.toString('latin1').replace(/^-----(BEGIN|END) (?:TRUSTED|X509) CERT/gm, '-----$1 CERT'), 'latin1')
        : bytes;
}

class SecureContext {
    #native = binding.context();
    #min = TLS1_2_VERSION;
    #max = TLS1_3_VERSION;
    #options = 0;
    #ciphers = [];
    #suites = undefined;
    #groups = undefined;
    #trusts = false; // somebody in particular: there was a `ca`
    #sigalgs = undefined;
    #timeout = DEFAULT_TIMEOUT;
    #sessionIdContext = '';
    #partial = false;
    #ticketKeys = undefined;
    #ticketKeysSet = undefined;

    init(secureProtocol, min, max) {
        [this.#min, this.#max] = secureProtocol ? methodRange(secureProtocol, min, max) : [min, max];

        // Not raised quietly: a program that insists on an old version is
        // talking to something old, and should hear why that cannot work.
        if (this.#max < TLS1_2_VERSION) {
            throw Object.assign(
                new Error('This runtime has TLSv1.2 and TLSv1.3 only, and the options ask for an older version. ' +
                    'See runtime/docs/omissions.md.'),
                { code: 'ERR_SSL_UNSUPPORTED_PROTOCOL', library: 'SSL routines', reason: 'unsupported protocol' });
        }
    }

    getMinProto() {
        return this.#min;
    }

    getMaxProto() {
        return this.#max;
    }

    setMinProto(version) {
        this.#min = version;
    }

    setOptions(options) {
        this.#options = options;
    }

    setCiphers(list) {
        this.#ciphers = parseCipherList(list);
    }

    setCipherSuites(list) {
        this.#suites = parseCipherSuites(list);
    }

    setECDHCurve(list) {
        this.#groups = parseGroups(list);
    }

    setSigalgs(list) {
        this.#sigalgs = parseSignatureAlgorithms(list);
    }

    // Returns what to warn about, which is nothing: there is no finite-field
    // Diffie-Hellman for the parameters to be used in.
    setDHParam() {}

    // Says whose sessions may be resumed where.
    setSessionIdContext(id) {
        this.#sessionIdContext = id;
    }

    setAllowPartialTrustChain() {
        this.#partial = true;
    }

    setSessionTimeout(seconds) {
        this.#timeout = seconds;
    }

    // Anything that is not a certificate is passed over, as OpenSSL does it: a
    // list that has none trusts nobody.
    addCACert(certificate) {
        this.#trusts = true;
        this.#native.addCA(certificateBytes(certificate));
    }

    addRootCerts() {
        if (userRoots) {
            userRoots.forEach(each => this.#native.addCA(asBytes(each)));

            return;
        }

        this.#native.useRoots();

        for (const each of getExtraCACertificates()) {
            this.#native.addCA(asBytes(each));
        }
    }

    addCRL(list) {
        if (this.#native.addCRL(asBytes(list)) !== 0) {
            throw Object.assign(new Error('Failed to parse CRL'), { code: 'ERR_CRYPTO_OPERATION_FAILED' });
        }
    }

    setCert(certificate) {
        const result = this.#native.setCert(certificateBytes(certificate));

        if (result !== 0) {
            throw credentialError(result, 'certificate');
        }
    }

    setKey(key, passphrase) {
        const result = this.#native.setKey(asBytes(key), passphrase == null ? null : Buffer.from(passphrase));

        if (result !== 0) {
            throw credentialError(result, 'key');
        }
    }

    loadPKCS12() {
        throw Object.assign(
            new Error('PFX and PKCS#12 files are not supported by this runtime: give the certificate and the key ' +
                'as PEM, in the cert and key options. See runtime/docs/omissions.md.'),
            { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' });
    }

    setCertificateCompression() {}

    getTicketKeys() {
        return Buffer.from(this.#ticketKeys ??= Buffer.from(binding.random(48)));
    }

    setTicketKeys(keys) {
        const bytes = asBytes(keys);

        if (bytes.length !== 48) {
            throw new RangeError('Session ticket keys must be a 48-byte buffer');
        }

        this.#ticketKeys = Buffer.from(bytes);
        this.#ticketKeysSet = undefined;
    }

    getCertificate() {
        return this.#native?.certificates()[0];
    }

    supports(version) {
        return version >= this.#min && version <= this.#max;
    }

    getIssuer() {
        const certificate = this.getCertificate();

        return certificate && this.#native.issuers(certificate)?.[0];
    }

    // Our own, for internal/tls/handle.js.
    issuersOf(der) {
        return this.#native?.issuers(der);
    }

    // mbedTLS makes up new ticket keys when the ones it has are old, and a
    // server whose keys were set has others that know only those. So they are
    // given again before that happens, or if the clock was set.
    #refreshTicketKeys() {
        const now = Date.now();

        if (this.#ticketKeysSet === undefined || Math.abs(now - this.#ticketKeysSet) > this.#timeout * 500) {
            this.#native.setTicketKeys(this.getTicketKeys(), this.#timeout);
            this.#ticketKeysSet = now;
        }
    }

    // A connection with these settings, or the number of mbedTLS's error. What
    // `connection` is made of is in runtime/src/tls.c.
    //
    // `named` is the context for the name that a client asked a server for. Its
    // certificate and whom it trusts count, where it has them, and so do its
    // ciphers. The versions and the rest are the server's, as they are in Node:
    // addContext(name, { key, cert }) does not undo a server's minVersion.
    open(connection, named = this) {
        const identity = named.getCertificate() ? named : this;
        const trust = named.#trusts ? named : this;
        const options = this.#options;
        const min = Math.max(this.#min, options & SSL_OP_NO_TLSv1_2 ? TLS1_3_VERSION : TLS1_2_VERSION);
        const max = options & SSL_OP_NO_TLSv1_3 ? Math.min(this.#max, TLS1_2_VERSION) : this.#max;

        if (max < min) {
            return -0x6E80; // BAD_PROTOCOL_VERSION
        }

        const tickets = !(options & SSL_OP_NO_TICKET);

        if (connection.server && tickets) {
            this.#refreshTicketKeys();
        }

        if (connection.server) {
            connection.binding = Buffer.from(
                JSON.stringify([connection.askedFor, connection.requestCert, String(this.#sessionIdContext)]));
        }

        return binding.session(this.#native, identity.#native, trust.#native, {
            minVersion: min,
            maxVersion: max,
            tickets,
            serverOrder: Boolean(options & SSL_OP_CIPHER_SERVER_PREFERENCE),
            ciphers: [...this.#suites ?? parseCipherSuites(defaultSuites), ...named.#ciphers],
            groups: this.#groups,
            sigalgs: named.#sigalgs,
            partial: trust.#partial,
            timeout: this.#timeout,
            ...connection
        });
    }

    // Connections that are using it keep what they need.
    close() {
        this.#native = undefined;
    }
}

const defaultSuites = 'TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384';

// --- certificates ------------------------------------------------------------

const splitPem = text => text.match(/-----BEGIN CERTIFICATE-----[^-]*-----END CERTIFICATE-----/g) ?? [];

// What tls.setDefaultCACertificates() replaced ours with.
let userRoots = null;
let extraRoots;

function resetRootCertStore(certificates) {
    const found = certificates.flatMap(each => splitPem(asBytes(each).toString('latin1')));
    const check = binding.context();

    for (const each of found) {
        const result = check.addCA(asBytes(each));

        if (result < 0) {
            throw credentialError(result, 'certificate');
        }
    }

    if (found.length === 0 && certificates.length > 0) {
        throw credentialError(-0x1080, 'certificate');
    }

    userRoots = [...new Set(found)];
}

function getExtraCACertificates() {
    const path = process.env.NODE_EXTRA_CA_CERTS;

    if (extraRoots === undefined) {
        extraRoots = [];

        if (path) {
            try {
                extraRoots = splitPem(require('fs').readFileSync(path, 'latin1'));
            } catch (err) {
                process.emitWarning(`Ignoring extra certs from \`${path}\`, load failed: ${err.message}`);
            }
        }
    }

    return extraRoots.map(each => `${each}\n`);
}

module.exports = {
    SecureContext,
    getBundledRootCertificates: () => splitPem(binding.roots()),
    getCertificateCompressionAlgorithms: () => [],
    getExtraCACertificates,
    getSSLCiphers: cipherNames,
    getSystemCACertificates: () => [],
    getUserRootCertificates: () => [...userRoots ?? []],
    parseCertificate,
    resetRootCertStore,
    startLoadingCertificatesOffThread() {}
};
