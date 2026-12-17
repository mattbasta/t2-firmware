// A certificate, as the object getPeerCertificate() has always returned.
//
// mbedTLS has parsed and checked it already, but keeps only what a handshake
// needs, so this reads the rest from the encoded form. What each field looks
// like is OpenSSL's doing: tls.checkServerIdentity and a decade of programs take
// these strings apart.

'use strict';

// --- DER ---------------------------------------------------------------------

const UNIVERSAL = { BOOLEAN: 1, INTEGER: 2, BIT_STRING: 3, OCTET_STRING: 4, OID: 6, SEQUENCE: 0x30, SET: 0x31 };

// One value: its tag, what is in it, and all of it.
function* readAll(bytes) {
    let at = 0;

    while (at < bytes.length) {
        const start = at;
        const tag = bytes[at++];
        let length = bytes[at++];

        if (length > 0x80) {
            const size = length & 0x7f;

            length = size <= 4 && at + size <= bytes.length ? bytes.readUIntBE(at, size) : Infinity;
            at += size;
        }

        if (!(at + length <= bytes.length)) {
            throw new Error('malformed certificate');
        }

        at += length;
        yield { tag, body: bytes.subarray(at - length, at), raw: bytes.subarray(start, at) };
    }
}

const read = bytes => [...readAll(bytes)];

function readOid(bytes) {
    const parts = [];
    let value = 0;

    for (const byte of bytes) {
        value = value * 128 + (byte & 0x7f);

        if (byte < 0x80) {
            parts.push(value);
            value = 0;
        }
    }

    const top = Math.min(Math.floor(parts[0] / 40), 2);

    return [top, parts[0] - top * 40, ...parts.slice(1)].join('.');
}

function readText(tag, bytes) {
    switch (tag) {
    case 12: // UTF8String
        return bytes.toString('utf8');
    case 28: // UniversalString
        return String.fromCodePoint(...Array.from({ length: bytes.length >> 2 }, (_, i) => bytes.readUInt32BE(i * 4)));
    case 30: // BMPString
        return Buffer.from(bytes.subarray(0, bytes.length & ~1)).swap16().toString('utf16le');
    default:
        return bytes.toString('latin1');
    }
}

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// 'Dec  7 21:54:00 2026 GMT'
function readTime({ tag, body }) {
    let digits = body.toString('latin1');

    if (tag === 23) { // UTCTime, with two digits for the year
        digits = (Number(digits.slice(0, 2)) < 50 ? '20' : '19') + digits;
    }

    const [, year, month, day, hour, minute, second] = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?/.exec(digits) ?? [];

    return `${months[month - 1]} ${String(Number(day)).padStart(2)} ${hour}:${minute}:${second ?? '00'} ${year} GMT`;
}

const upperHex = bytes => bytes.toString('hex').toUpperCase();

function readInteger(bytes) {
    let start = 0;

    while (start < bytes.length - 1 && bytes[start] === 0) {
        start++;
    }

    return bytes.subarray(start);
}

// --- names -------------------------------------------------------------------

const nameTypes = {
    '2.5.4.3': 'CN',
    '2.5.4.4': 'SN',
    '2.5.4.5': 'serialNumber',
    '2.5.4.6': 'C',
    '2.5.4.7': 'L',
    '2.5.4.8': 'ST',
    '2.5.4.9': 'street',
    '2.5.4.10': 'O',
    '2.5.4.11': 'OU',
    '2.5.4.12': 'title',
    '2.5.4.13': 'description',
    '2.5.4.15': 'businessCategory',
    '2.5.4.17': 'postalCode',
    '2.5.4.41': 'name',
    '2.5.4.42': 'GN',
    '2.5.4.43': 'initials',
    '2.5.4.46': 'dnQualifier',
    '2.5.4.97': 'organizationIdentifier',
    '0.9.2342.19200300.100.1.1': 'UID',
    '0.9.2342.19200300.100.1.25': 'DC',
    '1.2.840.113549.1.9.1': 'emailAddress',
    '1.3.6.1.4.1.311.60.2.1.1': 'jurisdictionL',
    '1.3.6.1.4.1.311.60.2.1.2': 'jurisdictionST',
    '1.3.6.1.4.1.311.60.2.1.3': 'jurisdictionC'
};

function* nameEntries(bytes) {
    for (const set of readAll(bytes)) {
        for (const pair of readAll(set.body)) {
            const [type, value] = read(pair.body);
            const oid = readOid(type.body);

            yield [nameTypes[oid] ?? oid, readText(value.tag, value.body)];
        }
    }
}

// What there is more than one of becomes a list.
function readName(bytes) {
    const name = { __proto__: null };

    for (const [type, value] of nameEntries(bytes)) {
        if (type in name) {
            name[type] = [].concat(name[type], value);
        } else {
            name[type] = value;
        }
    }

    return name;
}

function ipv6(bytes) {
    return Array.from({ length: 8 }, (_, i) => bytes.readUInt16BE(i * 2).toString(16).toUpperCase()).join(':');
}

// The names are joined with commas, so one with a comma in it could pass itself
// off as two. Anything but plain text is quoted, as a JSON string, and
// tls.checkServerIdentity knows to undo that (CVE-2021-44532).
function altName(kind, value) {
    if (/^[ -~]*$/.test(value) && !/["\\,']/.test(value)) {
        return `${kind}:${value}`;
    }

    const quoted = value.replace(/["\\]|[^ -~]|,/g, char => {
        if (char === '"' || char === '\\') {
            return `\\${char}`;
        }

        return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
    });

    return `${kind}:"${quoted}"`;
}

function readGeneralName({ tag, body }) {
    switch (tag & 0x1f) {
    case 0:
        return 'othername:<unsupported>';
    case 1:
        return altName('email', body.toString('latin1'));
    case 2:
        return altName('DNS', body.toString('latin1'));
    case 4:
        return altName('DirName', [...nameEntries(read(body)[0].body)].map(pair => pair.join('=')).join(','));
    case 6:
        return altName('URI', body.toString('latin1'));
    case 7:
        if (body.length === 4) {
            return `IP Address:${body.join('.')}`;
        }

        return `IP Address:${body.length === 16 ? ipv6(body) : '<invalid>'}`;
    case 8:
        return `Registered ID:${readOid(body)}`;
    default:
        return '<unsupported>';
    }
}

const accessMethods = { '1.3.6.1.5.5.7.48.1': 'OCSP', '1.3.6.1.5.5.7.48.2': 'CA Issuers' };

function readInfoAccess(bytes) {
    let text = '';

    for (const description of readAll(read(bytes)[0].body)) {
        const [method, location] = read(description.body);
        const oid = readOid(method.body);

        text += `${accessMethods[oid] ?? oid} - ${readGeneralName(location)}\n`;
    }

    return text;
}

// --- keys --------------------------------------------------------------------

const curves = {
    '1.2.840.10045.3.1.7': ['prime256v1', 'P-256', 256],
    '1.3.132.0.34': ['secp384r1', 'P-384', 384],
    '1.3.132.0.35': ['secp521r1', 'P-521', 521],
    '1.3.132.0.10': ['secp256k1', undefined, 256]
};

function readKey({ body, raw }) {
    const [algorithm, { body: bits }] = read(body);
    const [type, parameters] = read(algorithm.body);
    const key = bits.subarray(1); // past the count of unused bits

    switch (readOid(type.body)) {
    case '1.2.840.113549.1.1.1': {
        const [modulus, exponent] = read(read(key)[0].body).map(({ body: number }) => readInteger(number));

        return {
            modulus: upperHex(modulus),
            exponent: `0x${exponent.toString('hex').replace(/^0+/, '')}`,
            pubkey: Buffer.from(raw),
            bits: modulus.length * 8 - Math.clz32(modulus[0]) + 24
        };
    }
    case '1.2.840.10045.2.1': {
        const [asn1Curve, nistCurve, size] = curves[readOid(parameters.body)] ?? [];

        return { pubkey: Buffer.from(key), bits: size, asn1Curve, nistCurve };
    }
    default:
        return {};
    }
}

// --- the certificate ---------------------------------------------------------

// Its outermost parts, by position.
function split(der) {
    const parts = read(read(read(der)[0].body)[0].body);

    if (parts[0].tag !== 0xa0) {
        parts.unshift(null); // version 1 does not say so
    }

    const [, serial, , issuer, validity, subject, key, ...rest] = parts;

    return { serial, issuer, validity, subject, key, extensions: rest.find(({ tag }) => tag === 0xa3) };
}

// Names that cannot be read are not the same as none: without any, the common
// name is checked instead. 'DNS:' is what Node says, and matches no host.
function readAltNames(value) {
    try {
        const names = read(read(value)[0].body);

        return names.some(({ tag }) => (tag & 0x1f) > 8) ? 'DNS:' : names.map(readGeneralName).join(', ');
    } catch {
        return 'DNS:';
    }
}

function readExtensions(extensions) {
    const found = {};

    for (const extension of extensions ? readAll(read(extensions.body)[0].body) : []) {
        const parts = read(extension.body);
        const value = parts.at(-1).body;

        switch (readOid(parts[0].body)) {
        case '2.5.29.17':
            found.subjectaltname = readAltNames(value);
            break;
        case '2.5.29.19':
            found.ca = read(read(value)[0].body).some(({ tag, body }) => tag === UNIVERSAL.BOOLEAN && body[0] !== 0);
            break;
        case '2.5.29.37':
            found.usage = read(read(value)[0].body).map(({ body }) => readOid(body));
            break;
        case '1.3.6.1.5.5.7.1.1':
            found.infoAccess = readInfoAccess(value);
            break;
        }
    }

    return found;
}

function fingerprint(hash, der) {
    return upperHex(Buffer.from(__native.tls.digest(hash, der).buffer)).match(/../g).join(':');
}

function parseCertificate(der) {
    const raw = Buffer.from(der.buffer, der.byteOffset, der.length);
    const { serial, issuer, validity, subject, key, extensions } = split(raw);
    const { subjectaltname, infoAccess, ca = false, usage } = readExtensions(extensions);
    const { modulus, exponent, pubkey, bits, asn1Curve, nistCurve } = readKey(key);
    const [from, to] = read(validity.body);

    return {
        subject: readName(subject.body),
        issuer: readName(issuer.body),
        subjectaltname,
        infoAccess,
        ca,
        modulus,
        exponent,
        pubkey,
        bits,
        valid_from: readTime(from),
        valid_to: readTime(to),
        fingerprint: fingerprint('SHA1', raw),
        fingerprint256: fingerprint('SHA256', raw),
        fingerprint512: fingerprint('SHA512', raw),
        ext_key_usage: usage,
        serialNumber: upperHex(readInteger(serial.body)),
        raw,
        asn1Curve,
        nistCurve
    };
}

// The first certificate of `chain`, with each one's issuer as its
// issuerCertificate, up to a root, which is its own. `lookUp` finds the
// certificates we trust that could have issued the one it is given.
function parseChain(chain, lookUp) {
    const first = parseCertificate(chain[0]);
    const others = chain.slice(1);
    let current = first;
    let der = chain[0];

    // As long as a chain can be. Two certificates can each claim that the other
    // one issued them.
    for (let depth = 0; depth < 10; depth++) {
        const { subject, issuer } = split(Buffer.from(der.buffer, der.byteOffset, der.length));

        if (issuer.raw.equals(subject.raw)) {
            current.issuerCertificate = current;

            break;
        }

        const isIssuer = each =>
            split(Buffer.from(each.buffer, each.byteOffset, each.length)).subject.raw.equals(issuer.raw);

        der = others.find(isIssuer) ?? lookUp(der)?.[0];

        if (der === undefined) {
            break;
        }

        current.issuerCertificate = parseCertificate(der);
        current = current.issuerCertificate;
    }

    return first;
}

module.exports = { parseCertificate, parseChain };
