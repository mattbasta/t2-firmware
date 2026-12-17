// Cipher suites, and OpenSSL's language for choosing them.
//
// https://docs.openssl.org/master/man1/openssl-ciphers/ — a list of names and
// of words for groups of them: 'ECDHE+AESGCM:HIGH:!aNULL'. Programs copy these
// lists from each other, so most of what is in one names suites we do not have.
// Those are passed over, as OpenSSL passes over what it was built without.

'use strict';

const { sslError } = require('internal/tls/ssl_error');

// TLS-ECDHE-RSA-WITH-AES-128-CBC-SHA256, or TLS1-3-AES-128-GCM-SHA256.
function describe([id, mbedtlsName]) {
    if (mbedtlsName.startsWith('TLS1-3-')) {
        const name = `TLS_${mbedtlsName.slice(7).replaceAll('-', '_')}`;

        return { id, name, standardName: name, version: 'TLSv1.3', tags: new Set() };
    }

    const standardName = mbedtlsName.replaceAll('-', '_');
    const [, auth, bulk] = /^TLS_ECDHE_(RSA|ECDSA)_WITH_(.*)$/.exec(standardName) ?? [];
    const tags = new Set(['ALL', 'HIGH', 'DEFAULT']);
    let name;

    if (auth !== undefined) {
        const aead = !bulk.includes('CBC');
        const mac = bulk.slice(bulk.lastIndexOf('_') + 1);
        const key = /AES_(\d+)/.exec(bulk)?.[1] ?? '256';

        for (const tag of ['ECDHE', 'EECDH', 'kECDHE', 'kEECDH', `a${auth}`]) {
            tags.add(tag);
        }

        if (auth === 'ECDSA') {
            tags.add('ECDSA');
        }

        if (bulk.startsWith('AES')) {
            tags.add('AES').add(`AES${key}`);
        }

        if (bulk.includes('GCM')) {
            tags.add('AESGCM');
        }

        if (bulk.startsWith('CHACHA20')) {
            tags.add('CHACHA20');
            name = `ECDHE-${auth}-CHACHA20-POLY1305`;
        } else {
            name = `ECDHE-${auth}-AES${key}${aead ? '-GCM' : ''}-${mac}`;
        }

        if (!aead) {
            tags.add(mac);

            if (mac === 'SHA') {
                tags.add('SHA1');
            }
        }

        if (aead || mac !== 'SHA') {
            tags.add('TLSv1.2');
        } else {
            tags.add('TLSv1').add('TLSv1.0').add('SSLv3');
        }
    } else {
        // Not one that this build should have, so only asked for by name.
        tags.clear();
        name = mbedtlsName;
    }

    return { id, name, standardName, version: tags.has('TLSv1') ? 'TLSv1' : 'TLSv1.2', tags };
}

let suites;

function all() {
    return suites ??= __native.tls.ciphers().map(describe);
}

const noMatch = () => sslError('no cipher match');

// For TLS 1.2. Returns ids, the preferred first.
function parseCipherList(list) {
    const known = all().filter(({ version }) => version !== 'TLSv1.3');
    const killed = new Set();
    let chosen = [];

    for (const element of list.split(/[:, ;]+/)) {
        if (element === '@STRENGTH') {
            const bits = suite => (suite.tags.has('AES128') ? 128 : 256);

            chosen.sort((a, b) => bits(b) - bits(a));
            continue;
        }

        const [, operator, words] = /^([-+!]?)([^@]*)/.exec(element);

        if (words === '') {
            continue; // @SECLEVEL=, or nothing between two colons
        }

        const wanted = words.split('+');
        const matches = known.filter(suite =>
            suite.name === words || suite.standardName === words || wanted.every(word => suite.tags.has(word)));

        if (operator === '') {
            chosen.push(...matches.filter(suite => !chosen.includes(suite) && !killed.has(suite)));
            continue;
        }

        const moved = chosen.filter(suite => matches.includes(suite));

        chosen = chosen.filter(suite => !matches.includes(suite));

        if (operator === '+') {
            chosen.push(...moved);
        } else if (operator === '!') {
            matches.forEach(suite => killed.add(suite));
        }
    }

    if (chosen.length === 0 && list !== '') {
        throw noMatch();
    }

    return chosen.map(({ id }) => id);
}

// For TLS 1.3, where there are only names.
function parseCipherSuites(list) {
    const known = all().filter(({ version }) => version === 'TLSv1.3');
    const ids = list.split(':').map(name => known.find(suite => suite.name === name)?.id);
    const chosen = ids.filter((id, i) => id !== undefined && ids.indexOf(id) === i);

    if (chosen.length === 0) {
        throw noMatch();
    }

    return chosen;
}

// --- curves and signature algorithms, as TLS numbers them ---------------------

const groups = {
    'P-256': 23,
    'PRIME256V1': 23,
    'SECP256R1': 23,
    'P-384': 24,
    'SECP384R1': 24,
    'P-521': 25,
    'SECP521R1': 25,
    'X25519': 29
};

// undefined for 'auto'. Ones we do not have are passed over, if there is one
// that we do.
function parseGroups(list) {
    if (list === 'auto') {
        return undefined;
    }

    const ids = list.split(/[:/]/).map(name => groups[name.replace(/^[?*]+/, '').toUpperCase()]);
    const chosen = ids.filter((id, i) => id !== undefined && ids.indexOf(id) === i);

    if (chosen.length === 0) {
        throw Object.assign(new Error('Failed to set ECDH curve'), { code: 'ERR_CRYPTO_OPERATION_FAILED' });
    }

    return chosen;
}

const hashes = { SHA256: 4, SHA384: 5, SHA512: 6 };

function signatureIds(name) {
    const [, key, hash] = /^(RSA-PSS|PSS|RSA|ECDSA)\+(SHA\d+)$/i.exec(name) ?? [];
    const number = hashes[hash?.toUpperCase()];

    if (number !== undefined) {
        switch (key.toUpperCase()) {
        case 'RSA':
            return [number << 8 | 1];
        case 'ECDSA':
            return [number << 8 | 3];
        default:
            return [0x0800 | number];
        }
    }

    return {
        ecdsa_secp256r1_sha256: [0x0403],
        ecdsa_secp384r1_sha384: [0x0503],
        ecdsa_secp521r1_sha512: [0x0603],
        rsa_pss_rsae_sha256: [0x0804],
        rsa_pss_rsae_sha384: [0x0805],
        rsa_pss_rsae_sha512: [0x0806],
        rsa_pkcs1_sha256: [0x0401],
        rsa_pkcs1_sha384: [0x0501],
        rsa_pkcs1_sha512: [0x0601]
    }[name.toLowerCase()] ?? [];
}

function parseSignatureAlgorithms(list) {
    const chosen = list.split(':').flatMap(signatureIds);

    if (chosen.length === 0) {
        throw sslError('no suitable signature algorithm');
    }

    return chosen;
}

module.exports = {
    cipherNames: () => all().map(({ name }) => name),
    findCipher: id => all().find(suite => suite.id === id),
    parseCipherList,
    parseCipherSuites,
    parseGroups,
    parseSignatureAlgorithms
};
