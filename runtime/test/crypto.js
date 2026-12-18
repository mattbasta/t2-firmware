// node:crypto — digests, HMAC, random bytes, PBKDF2, HKDF, timingSafeEqual.
//
// Differential: every assertion must hold on stock Node as well, except those
// under `ours`, which say what this runtime leaves out.
//
//   runtime/test/run.sh <node>        # this runtime
//   node runtime/test/crypto.js       # the reference

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Writable } = require('stream');

const ours = !process.versions.v8;

let fail = 0;
const eq = (actual, expected, label) => {
    if (String(actual) !== String(expected)) {
        fail++;
        console.log('FAIL', label, '->', actual, '!=', expected);
    }
};

const throwsCode = (fn, code, label) => {
    try {
        fn();
        fail++;
        console.log('FAIL', label, '-> did not throw');
    } catch (err) {
        eq(err.code, code, label);
    }
};

const hex = value => Buffer.from(value).toString('hex');

// --- digests: published answers ------------------------------------------------

// FIPS 180-4 and FIPS 202 examples, and RFC 1321's for MD5.
const abc = {
    'md5': '900150983cd24fb0d6963f7d28e17f72',
    'sha1': 'a9993e364706816aba3e25717850c26c9cd0d89d',
    'sha224': '23097d223405d8228642a477bda255b32aadbce4bda0b3f7e36c9da7',
    'sha256': 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    'sha384': 'cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed' +
        '8086072ba1e7cc2358baeca134c825a7',
    'sha512': 'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a' +
        '2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
    'sha3-224': 'e642824c3f8cf24ad09234ee7d3c766fc9a3a5168d0c94ad73b46fdf',
    'sha3-256': '3a985da74fe225b2045c172d6bd390bd855f086e3e9d525b46bfe24511431532',
    'sha3-384': 'ec01498288516fc926459f58e2c6ad8df9b473cb0fc08c2596da7cf0e49be4b2' +
        '98d88cea927ac7f539f1edf228376d25',
    'sha3-512': 'b751850b1a57168a5693cd924b6b096e08f621827444f70d884f5d0240d2712e' +
        '10e116e9192af3c91a7ec57647e3934057340b4cf408d5a56592f8274eec53f0'
};

const empty = {
    'md5': 'd41d8cd98f00b204e9800998ecf8427e',
    'sha1': 'da39a3ee5e6b4b0d3255bfef95601890afd80709',
    'sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    'sha3-256': 'a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a'
};

for (const [name, answer] of Object.entries(abc)) {
    eq(crypto.createHash(name).update('abc').digest('hex'), answer, `${name} of "abc"`);
    eq(crypto.createHash(name).update('a').update('').update('bc').digest('hex'), answer, `${name} in pieces`);
    eq(crypto.hash(name, 'abc'), answer, `crypto.hash ${name}`);
    eq(crypto.createHash(name).digest().length, answer.length / 2, `${name} digest length`);
    eq(crypto.getHashes().includes(name), true, `getHashes() lists ${name}`);
}

for (const [name, answer] of Object.entries(empty)) {
    eq(crypto.createHash(name).digest('hex'), answer, `${name} of nothing`);
}

// A million 'a's, the long example from the same standards, fed in uneven pieces
// so that block boundaries fall inside and between updates.
{
    const million = Buffer.alloc(1000000, 'a');
    const sha256 = crypto.createHash('sha256');
    const sha1 = crypto.createHash('sha1');

    for (let at = 0, step = 1; at < million.length; at += step, step = step * 3 % 1021 + 1) {
        const piece = million.subarray(at, at + step);

        sha256.update(piece);
        sha1.update(piece);
    }

    eq(sha256.digest('hex'), 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0', 'sha256 of 1,000,000 a');
    eq(sha1.digest('hex'), '34aa973cd4c4daa4f61eeb2bdbad27316534016f', 'sha1 of 1,000,000 a');
    eq(crypto.hash('sha512', million).slice(0, 32), 'e718483d0ce769644e2e42c7bc15b463', 'sha512 one-shot of 1,000,000 a');
}

// --- names ---------------------------------------------------------------------

for (const name of ['SHA256', 'Sha256', 'sha-256', 'SHA2-256', 'RSA-SHA256', 'sha256WithRSAEncryption']) {
    eq(crypto.createHash(name).update('abc').digest('hex'), abc.sha256, `createHash('${name}')`);
    eq(crypto.createHmac(name, 'k').update('abc').digest('hex'),
        crypto.createHmac('sha256', 'k').update('abc').digest('hex'), `createHmac('${name}')`);
}

eq(crypto.createHash('SHA-1').update('abc').digest('hex'), abc.sha1, "createHash('SHA-1')");
eq(crypto.createHash('ssl3-md5').update('abc').digest('hex'), abc.md5, "createHash('ssl3-md5')");
eq(crypto.createHash('SHA3-256').update('abc').digest('hex'), abc['sha3-256'], "createHash('SHA3-256')");

try {
    crypto.createHash('no-such-digest');
    eq('returned', 'threw', 'an unknown digest');
} catch (err) {
    eq(err.message, 'Digest method not supported', 'an unknown digest is refused');
}

throwsCode(() => crypto.createHmac('no-such-digest', 'k'), 'ERR_CRYPTO_INVALID_DIGEST', 'createHmac refuses one too');
throwsCode(() => crypto.createHash(), 'ERR_INVALID_ARG_TYPE', 'createHash() with no name');
throwsCode(() => crypto.createHash('sha256', { outputLength: 5 }),
    'ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH', 'a length for a digest that has only one');
eq(crypto.createHash('sha256', { outputLength: 32 }).digest('hex'), empty.sha256, 'unless it is that one');

{
    const names = crypto.getHashes();

    eq(Array.isArray(names) && names.length > 5, true, 'getHashes() is a list');
    eq(names.join(), [...new Set(names)].sort().join(), 'sorted, each once');
    eq(crypto.getHashes() !== names, true, 'and a fresh copy');

    if (ours) {
        for (const name of names) {
            eq(crypto.createHash(name).digest().length > 0, true, `getHashes() name ${name} works`);
        }
    }
}

// --- what goes in, what comes out -----------------------------------------------

{
    const bytes = Buffer.from('abc');
    const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
    const padded = Buffer.concat([Buffer.from('xx'), bytes, Buffer.from('yyy')]);

    eq(sha256(new Uint8Array(bytes)), abc.sha256, 'Uint8Array in');
    eq(sha256(new DataView(padded.buffer, padded.byteOffset + 2, 3)), abc.sha256, 'DataView in, by its window');
    eq(sha256(padded.subarray(2, 5)), abc.sha256, 'a slice in, by its window');
    eq(sha256(new Uint16Array([0x6261, 0x0063]).subarray(0, 1)), crypto.hash('sha256', 'ab'), 'Uint16Array in, by its bytes');
    eq(crypto.createHash('sha256').update('616263', 'hex').digest('hex'), abc.sha256, 'hex in');
    eq(crypto.createHash('sha256').update('YWJj', 'base64').digest('hex'), abc.sha256, 'base64 in');
    eq(crypto.createHash('sha256').update('é', 'latin1').digest('hex'), sha256(Buffer.from([0xe9])), 'latin1 in');
    eq(crypto.createHash('sha256').update('é').digest('hex'), sha256(Buffer.from([0xc3, 0xa9])), 'utf8 by default');
    eq(crypto.hash('sha256', bytes), abc.sha256, 'crypto.hash takes bytes');
    eq(crypto.hash('sha256', 'YWJj', 'base64'), Buffer.from(sha256('YWJj'), 'hex').toString('base64'),
        'crypto.hash: the encoding is of the answer');
    eq(Buffer.isBuffer(crypto.hash('sha256', 'abc', 'buffer')), true, "crypto.hash(…, 'buffer')");
    eq(hex(crypto.hash('sha256', 'abc', { outputEncoding: 'buffer' })), abc.sha256, 'and as an option');
    throwsCode(() => crypto.hash('sha256', 'abc', 'no-such-encoding'), 'ERR_INVALID_ARG_VALUE', 'crypto.hash: bad encoding');
    throwsCode(() => crypto.hash('sha256', 5), 'ERR_INVALID_ARG_TYPE', 'crypto.hash: a number');

    const digest = encoding => crypto.createHash('sha256').update('abc').digest(encoding);
    const raw = Buffer.from(abc.sha256, 'hex');

    eq(Buffer.isBuffer(digest()), true, 'digest() is a Buffer');
    eq(Buffer.isBuffer(digest('buffer')), true, "digest('buffer') too");
    eq(hex(digest()), abc.sha256, 'holding the digest');
    eq(digest('base64'), raw.toString('base64'), 'base64 out');
    eq(digest('base64url'), raw.toString('base64url'), 'base64url out');
    eq(digest('latin1'), raw.toString('latin1'), 'latin1 out');
    eq(digest('binary'), raw.toString('latin1'), 'binary out');
    eq(digest('HEX'), abc.sha256, 'encodings in any case');

    throwsCode(() => crypto.createHash('sha256').update(5), 'ERR_INVALID_ARG_TYPE', 'update(number)');
    throwsCode(() => crypto.createHash('sha256').update(), 'ERR_INVALID_ARG_TYPE', 'update()');
    throwsCode(() => crypto.createHash('sha256').update({}), 'ERR_INVALID_ARG_TYPE', 'update({})');
    eq(crypto.createHash('sha256').update('é', 'no-such-encoding').digest('hex'), sha256('é'),
        'an encoding update() does not know is utf8');
}

// --- a Hash is used once ---------------------------------------------------------

{
    const hash = crypto.createHash('sha256').update('abc');

    eq(hash.update('') === hash, true, 'update() returns the hash');
    hash.digest();
    throwsCode(() => hash.update('more'), 'ERR_CRYPTO_HASH_FINALIZED', 'update() after digest()');
    throwsCode(() => hash.digest(), 'ERR_CRYPTO_HASH_FINALIZED', 'digest() twice');
    throwsCode(() => hash.copy(), 'ERR_CRYPTO_HASH_FINALIZED', 'copy() after digest()');

    const first = crypto.createHash('sha256').update('a');
    const second = first.copy();

    first.update('bc');
    second.update('zz');
    eq(second.copy().digest('hex'), crypto.hash('sha256', 'azz'), 'a copy of a copy');
    eq(first.digest('hex'), abc.sha256, 'copy() leaves the original its own state');
    eq(second.digest('hex'), crypto.hash('sha256', 'azz'), 'and has its own');

    for (const name of ['md5', 'sha1', 'sha384', 'sha512', 'sha3-256', 'sha3-512']) {
        const half = crypto.createHash(name).update('a');
        const other = half.copy().update('bc');

        eq(other.digest('hex'), abc[name], `copy() of ${name}`);
        eq(half.digest('hex'), crypto.hash(name, 'a'), `and what ${name} was copied from`);
    }

    eq(typeof crypto.Hash, 'function', 'crypto.Hash');
    eq(crypto.createHash('md5') instanceof crypto.Hash, true, 'createHash() makes one');
    eq(crypto.createHmac('md5', 'k') instanceof crypto.Hmac, true, 'createHmac() makes an Hmac');
}

// --- HMAC --------------------------------------------------------------------------

{
    // RFC 4231, cases 1, 2 and 6 (a key longer than a block).
    const hmac = (name, key, data) => crypto.createHmac(name, key).update(data).digest('hex');
    const longKey = Buffer.alloc(131, 0xaa);
    const longData = 'Test Using Larger Than Block-Size Key - Hash Key First';

    eq(hmac('sha256', Buffer.alloc(20, 0x0b), 'Hi There'),
        'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7', 'HMAC-SHA256, RFC 4231 case 1');
    eq(hmac('sha256', 'Jefe', 'what do ya want for nothing?'),
        '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843', 'case 2');
    eq(hmac('sha512', 'Jefe', 'what do ya want for nothing?'),
        '164b7a7bfcf819e2e395fbe73b56e0a387bd64222e831fd610270cd7ea250554' +
        '9758bf75c05a994a6d034f65f8f0e6fdcaeab1a34d4a6b4b636e070a38bce737', 'case 2, SHA-512');
    eq(hmac('sha256', longKey, longData),
        '60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54', 'case 6, a key longer than a block');
    eq(hmac('sha384', longKey, longData).slice(0, 32), '4ece084485813e9088d2c63a041bc5b4', 'case 6, SHA-384');
    // RFC 2202 for the older two.
    eq(hmac('md5', 'Jefe', 'what do ya want for nothing?'), '750c783e6ab0b503eaa86e310a5db738', 'HMAC-MD5, RFC 2202');
    eq(hmac('sha1', 'Jefe', 'what do ya want for nothing?'),
        'effcdf6ae5eb2fa2d27416d5f184df9c259a7c79', 'HMAC-SHA1, RFC 2202');
    eq(hmac('sha3-256', 'key', 'abc'),
        '09b6dbab8d11795ca7c8d82f1cf91682013c7cb980abbb25473be4ae7f7b5683', 'HMAC over SHA-3');

    eq(hmac('sha256', '', ''), 'b613679a0814d9ec772f95d778c35fc5ff1697c493715653c6c712144292c5ad', 'an empty key');
    eq(hmac('sha256', new Uint8Array([0x4a, 0x65, 0x66, 0x65]), 'what do ya want for nothing?'),
        hmac('sha256', 'Jefe', 'what do ya want for nothing?'), 'a key in bytes');
    eq(hmac('sha256', new Uint8Array([0x4a, 0x65, 0x66, 0x65]).buffer, 'what do ya want for nothing?'),
        hmac('sha256', 'Jefe', 'what do ya want for nothing?'), 'a key in an ArrayBuffer');
    eq(crypto.createHmac('sha256', '4a656665', { encoding: 'hex' }).update('what do ya want for nothing?').digest('hex'),
        hmac('sha256', 'Jefe', 'what do ya want for nothing?'), 'a key in hex');

    const mac = crypto.createHmac('sha256', 'k').update('a');

    eq(mac.update('b') === mac, true, 'update() returns the hmac');
    eq(mac.digest('hex'), hmac('sha256', 'k', 'ab'), 'in pieces');
    eq(mac.digest('hex'), '', 'digest() twice is empty, not an error');
    eq(mac.digest().length, 0, 'in bytes too');
    eq(typeof mac.copy, 'undefined', 'an Hmac has no copy()');

    throwsCode(() => crypto.createHmac('sha256'), 'ERR_INVALID_ARG_TYPE', 'createHmac() with no key');
    throwsCode(() => crypto.createHmac('sha256', 5), 'ERR_INVALID_ARG_TYPE', 'createHmac() with a number');
    throwsCode(() => crypto.createHmac(5, 'k'), 'ERR_INVALID_ARG_TYPE', 'createHmac(number)');
}

// --- timingSafeEqual ---------------------------------------------------------------

{
    const a = Buffer.from('0123456789abcdef');

    eq(crypto.timingSafeEqual(a, Buffer.from(a)), true, 'timingSafeEqual: equal');
    eq(crypto.timingSafeEqual(a, Buffer.from('0123456789abcdeF')), false, 'unequal in the last byte');
    eq(crypto.timingSafeEqual(a, Buffer.from('1123456789abcdef')), false, 'and in the first');
    eq(crypto.timingSafeEqual(Buffer.alloc(0), new Uint8Array(0)), true, 'nothing equals nothing');
    eq(crypto.timingSafeEqual(new Uint16Array([1]), new DataView(new Uint8Array([1, 0]).buffer)), true,
        'by bytes, whatever holds them');
    eq(crypto.timingSafeEqual(a.buffer.slice(a.byteOffset, a.byteOffset + 16), a), true, 'an ArrayBuffer');
    throwsCode(() => crypto.timingSafeEqual(a, a.subarray(1)), 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH', 'different lengths');
    throwsCode(() => crypto.timingSafeEqual('a', a), 'ERR_INVALID_ARG_TYPE', 'a string first');
    throwsCode(() => crypto.timingSafeEqual(a, 'a'), 'ERR_INVALID_ARG_TYPE', 'a string second');
}

// --- PBKDF2 and HKDF, synchronously ---------------------------------------------------

{
    // RFC 6070.
    eq(hex(crypto.pbkdf2Sync('password', 'salt', 1, 20, 'sha1')), '0c60c80f961f0e71f3a9b524af6012062fe037a6', 'PBKDF2, 1 round');
    eq(hex(crypto.pbkdf2Sync('password', 'salt', 2, 20, 'sha1')), 'ea6c014dc72d6f8ccd1ed92ace1d41f0d8de8957', '2 rounds');
    eq(hex(crypto.pbkdf2Sync('password', 'salt', 4096, 20, 'sha1')), '4b007901b765489abead49d926f721d065a429c1', '4096 rounds');
    eq(hex(crypto.pbkdf2Sync('passwordPASSWORDpassword', 'saltSALTsaltSALTsaltSALTsaltSALTsalt', 4096, 25, 'sha1')),
        '3d2eec4fe41c849b80c8d83662c0e44a8b291a964cf2f07038', 'longer than one block of output');
    eq(hex(crypto.pbkdf2Sync('pass\0word', 'sa\0lt', 4096, 16, 'sha1')), '56fa6aa75548099dcc37d7f03425e0c3', 'with NULs in both');
    // RFC 7914 §11.
    eq(hex(crypto.pbkdf2Sync('passwd', 'salt', 1, 64, 'sha256')),
        '55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc' +
        '49ca9cccf179b645991664b39d77ef317c71b845b1e30bd509112041d3a19783', 'PBKDF2 over SHA-256');
    eq(hex(crypto.pbkdf2Sync(Buffer.from('password'), new Uint8Array(Buffer.from('salt')), 1, 20, 'SHA1')),
        '0c60c80f961f0e71f3a9b524af6012062fe037a6', 'bytes for both, a name in capitals');
    eq(Buffer.isBuffer(crypto.pbkdf2Sync('p', 's', 1, 8, 'sha512')), true, 'a Buffer');
    eq(crypto.pbkdf2Sync('', '', 1, 8, 'sha512').length, 8, 'from nothing at all');
    eq(crypto.pbkdf2Sync('p', 's', 3, 100, 'sha3-256').length, 100, 'over SHA-3');

    // OpenSSL 3 will not derive a key of no bytes, so Node will not.
    for (const [label, derive] of [
        ['PBKDF2', () => crypto.pbkdf2Sync('p', 's', 1, 0, 'sha512')],
        ['HKDF', () => crypto.hkdfSync('sha256', 'key', 'salt', 'info', 0)]
    ]) {
        try {
            derive();
            eq('returned', 'threw', `${label} of no bytes`);
        } catch (err) {
            eq(err.message, `${label} derivation failed`, `${label} of no bytes is refused`);
        }
    }

    throwsCode(() => crypto.pbkdf2Sync('p', 's', 1, 8, 'no-such-digest'), 'ERR_CRYPTO_INVALID_DIGEST', 'an unknown digest');
    throwsCode(() => crypto.pbkdf2Sync('p', 's', 0, 8, 'sha1'), 'ERR_OUT_OF_RANGE', 'no rounds');
    throwsCode(() => crypto.pbkdf2Sync('p', 's', 1, -1, 'sha1'), 'ERR_OUT_OF_RANGE', 'a negative length');
    throwsCode(() => crypto.pbkdf2Sync('p', 's', 1, 8), 'ERR_INVALID_ARG_TYPE', 'no digest');
    throwsCode(() => crypto.pbkdf2Sync(5, 's', 1, 8, 'sha1'), 'ERR_INVALID_ARG_TYPE', 'a number for a password');
    throwsCode(() => crypto.pbkdf2('p', 's', 1, 8, 'sha1'), 'ERR_INVALID_ARG_TYPE', 'pbkdf2() with no callback');

    // RFC 5869, cases 1 and 3.
    const ikm = Buffer.alloc(22, 0x0b);
    const salt = Buffer.from('000102030405060708090a0b0c', 'hex');
    const info = Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex');
    const okm = '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865';
    const derived = crypto.hkdfSync('sha256', ikm, salt, info, 42);

    eq(derived instanceof ArrayBuffer, true, 'hkdfSync() gives an ArrayBuffer');
    eq(hex(derived), okm, 'HKDF, RFC 5869 case 1');
    eq(hex(crypto.hkdfSync('sha256', ikm, '', '', 42)),
        '8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8', 'case 3, no salt or info');
    eq(hex(crypto.hkdfSync('sha1', Buffer.alloc(11, 0x0b), salt, info, 42)),
        '085a01ea1b10f36933068b56efa5ad81a4f14b822f5b091568a9cdd4f155fda2c22e422478d305f3f896', 'case 4, SHA-1');
    eq(crypto.hkdfSync('sha256', 'key', 'salt', 'info', 255 * 32).byteLength, 8160, 'as much as the RFC allows');
    eq(crypto.hkdfSync('sha256', '', '', '', 8).byteLength, 8, 'from nothing at all');
    eq(hex(crypto.hkdfSync('sha512', 'key', new Uint8Array(3), new DataView(new ArrayBuffer(2)), 10)),
        hex(crypto.hkdfSync('sha512', Buffer.from('key'), Buffer.alloc(3), Buffer.alloc(2), 10)), 'whatever holds the bytes');

    throwsCode(() => crypto.hkdfSync('sha256', 'key', 'salt', 'info', 255 * 32 + 1), 'ERR_CRYPTO_INVALID_KEYLEN', 'more than that');
    throwsCode(() => crypto.hkdfSync('no-such-digest', 'key', 'salt', 'info', 8), 'ERR_CRYPTO_INVALID_DIGEST', 'an unknown digest');
    throwsCode(() => crypto.hkdfSync('sha256', 'key', 'salt', 'x'.repeat(1025), 8), 'ERR_OUT_OF_RANGE', 'too much info');
    throwsCode(() => crypto.hkdfSync('sha256', 5, 'salt', 'info', 8), 'ERR_INVALID_ARG_TYPE', 'a number for a key');
}

// --- random bytes, synchronously -----------------------------------------------------

{
    const some = crypto.randomBytes(32);

    eq(Buffer.isBuffer(some) && some.length, 32, 'randomBytes(32)');
    eq(some.some(byte => byte !== 0), true, 'not all zero');
    eq(some.equals(crypto.randomBytes(32)), false, 'nor the same twice');
    eq(crypto.randomBytes(0).length, 0, 'randomBytes(0)');
    eq(crypto.randomBytes(70000).length, 70000, 'more than one read of the generator');
    eq(crypto.pseudoRandomBytes === crypto.randomBytes || typeof crypto.pseudoRandomBytes === 'function', true,
        'pseudoRandomBytes');

    // Every byte value turns up in 64 kB unless something is masking bits.
    const seen = new Set(crypto.randomBytes(65536));

    eq(seen.size, 256, 'every byte value appears');

    throwsCode(() => crypto.randomBytes(-1), 'ERR_OUT_OF_RANGE', 'randomBytes(-1)');
    throwsCode(() => crypto.randomBytes('8'), 'ERR_INVALID_ARG_TYPE', "randomBytes('8')");
    throwsCode(() => crypto.randomBytes(2 ** 31), 'ERR_OUT_OF_RANGE', 'randomBytes(2^31)');
    throwsCode(() => crypto.randomBytes(8, 'not a function'), 'ERR_INVALID_ARG_TYPE', 'a callback that is not one');

    const target = Buffer.alloc(24);

    eq(crypto.randomFillSync(target, 8, 8) === target, true, 'randomFillSync() returns its buffer');
    eq(target.subarray(0, 8).every(byte => byte === 0), true, 'leaving what is before the offset');
    eq(target.subarray(16).every(byte => byte === 0), true, 'and after the size');
    eq(target.subarray(8, 16).some(byte => byte !== 0), true, 'and filling between');

    const words = new Uint32Array(8);

    crypto.randomFillSync(words, 2, 4);
    eq(words[0] === 0 && words[1] === 0 && words[6] === 0 && words[7] === 0, true, 'offsets count elements');
    eq(words.subarray(2, 6).some(word => word > 0xffff), true, 'and whole elements are filled');

    const windowed = new Uint8Array(new ArrayBuffer(32), 8, 8);

    crypto.randomFillSync(windowed);
    eq(new Uint8Array(windowed.buffer, 0, 8).every(byte => byte === 0) &&
        new Uint8Array(windowed.buffer, 16).every(byte => byte === 0), true, 'a view is filled only where it looks');
    eq(new Uint8Array(crypto.randomFillSync(new ArrayBuffer(16))).some(byte => byte !== 0), true, 'an ArrayBuffer');
    eq(new Uint8Array(crypto.randomFillSync(new DataView(new ArrayBuffer(16))).buffer).some(byte => byte !== 0), true,
        'a DataView');
    eq(crypto.randomFillSync(Buffer.alloc(0)).length, 0, 'nothing to fill');

    throwsCode(() => crypto.randomFillSync(target, 25), 'ERR_OUT_OF_RANGE', 'an offset past the end');
    throwsCode(() => crypto.randomFillSync(target, 20, 8), 'ERR_OUT_OF_RANGE', 'a size past the end');
    throwsCode(() => crypto.randomFillSync('string'), 'ERR_INVALID_ARG_TYPE', 'a string to fill');

    for (let round = 0; round < 500; round++) {
        const n = crypto.randomInt(3, 9);

        if (!Number.isInteger(n) || n < 3 || n >= 9) {
            eq(n, 'in [3, 9)', 'randomInt(3, 9)');
            break;
        }
    }

    const rolls = new Set();

    for (let round = 0; round < 400; round++) {
        rolls.add(crypto.randomInt(6));
    }

    eq([...rolls].sort().join(), '0,1,2,3,4,5', 'randomInt(6) reaches every value');
    eq(crypto.randomInt(5, 6), 5, 'a range of one');
    eq(crypto.randomInt(2 ** 47) < 2 ** 47, true, 'a wide range');
    throwsCode(() => crypto.randomInt(9, 3), 'ERR_OUT_OF_RANGE', 'randomInt(9, 3)');
    throwsCode(() => crypto.randomInt(0, 2 ** 48 + 2), 'ERR_OUT_OF_RANGE', 'a range wider than 48 bits');
    throwsCode(() => crypto.randomInt(1.5), 'ERR_INVALID_ARG_TYPE', 'randomInt(1.5)');

    const uuid = crypto.randomUUID();

    eq(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uuid), true, `randomUUID(): ${uuid}`);
    eq(new Set(Array.from({ length: 300 }, () => crypto.randomUUID())).size, 300, 'three hundred, all different');
    eq(/^[0-9a-f-]{36}$/.test(crypto.randomUUID({ disableEntropyCache: true })), true, 'without the cache');
    throwsCode(() => crypto.randomUUID(5), 'ERR_INVALID_ARG_TYPE', 'randomUUID(5)');

    // The global crypto is the same thing reached another way.
    eq(crypto.webcrypto === globalThis.crypto, true, 'crypto.webcrypto is the global crypto');
    eq(crypto.getRandomValues(new Uint8Array(16)).some(byte => byte !== 0), true, 'crypto.getRandomValues()');
    eq(typeof crypto.subtle, 'object', 'crypto.subtle');
}

// --- the rest of the module ------------------------------------------------------------

eq(require('node:crypto') === crypto, true, "require('node:crypto')");
eq(typeof crypto.constants, 'object', 'crypto.constants');
eq(crypto.getFips(), 0, 'getFips()');
eq(crypto.setFips(false), undefined, 'setFips(false)');
throwsCode(() => crypto.setEngine('x'), 'ERR_CRYPTO_CUSTOM_ENGINE_NOT_SUPPORTED', 'setEngine()');
eq(Array.isArray(crypto.getCiphers()) && Array.isArray(crypto.getCurves()), true, 'getCiphers() and getCurves() are lists');

for (const name of ['createCipheriv', 'createDecipheriv', 'createSign', 'createVerify', 'createECDH', 'createDiffieHellman',
    'generateKeyPairSync', 'createPublicKey', 'createPrivateKey', 'createSecretKey', 'scryptSync', 'publicEncrypt',
    'privateDecrypt', 'sign', 'verify', 'X509Certificate', 'KeyObject', 'Certificate']) {
    eq(typeof crypto[name], 'function', `crypto.${name} is there to be asked for`);
}

if (ours) {
    // What is not built says so, by name, rather than being absent or wrong
    // (runtime/docs/omissions.md).
    const missing = {
        createCipheriv: () => crypto.createCipheriv('aes-128-gcm', Buffer.alloc(16), Buffer.alloc(12)),
        createDecipheriv: () => crypto.createDecipheriv('aes-128-gcm', Buffer.alloc(16), Buffer.alloc(12)),
        createSign: () => crypto.createSign('sha256'),
        createVerify: () => crypto.createVerify('sha256'),
        sign: () => crypto.sign('sha256', Buffer.alloc(1), 'key'),
        createECDH: () => crypto.createECDH('prime256v1'),
        createDiffieHellman: () => crypto.createDiffieHellman(512),
        generateKeyPairSync: () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }),
        createPublicKey: () => crypto.createPublicKey('pem'),
        createSecretKey: () => crypto.createSecretKey(Buffer.alloc(16)),
        scryptSync: () => crypto.scryptSync('p', 's', 16),
        publicEncrypt: () => crypto.publicEncrypt('pem', Buffer.alloc(1)),
        X509Certificate: () => new crypto.X509Certificate('pem'),
        generatePrimeSync: () => crypto.generatePrimeSync(32)
    };

    // Each also writes its stack to stderr the first time, for the program that
    // swallows the error. Kept off the terminal here, and counted.
    const say = console.error;
    let said = 0;

    console.error = () => said++;

    try {
        for (const [name, call] of Object.entries(missing)) {
            throwsCode(call, 'ERR_NOT_IMPLEMENTED', `crypto.${name} says it is not built`);
            throwsCode(call, 'ERR_NOT_IMPLEMENTED', `crypto.${name}, asked again`);
        }
    } finally {
        console.error = say;
    }

    eq(said, Object.keys(missing).length, 'and each is logged once');

    for (const name of ['ripemd160', 'sha512-256', 'shake128', 'blake2b512']) {
        eq(crypto.getHashes().includes(name), false, `getHashes() does not claim ${name}`);
    }

    eq(crypto.getCiphers().length, 0, 'getCiphers() claims none');
}

// --- asynchronously, and as streams -----------------------------------------------------

const call = (fn, ...args) => new Promise((resolve, reject) => {
    fn(...args, (err, value) => (err ? reject(err) : resolve(value)));
});

async function main() {
    // A callback never arrives before the call returns.
    let returned = false;
    const pending = call(crypto.randomBytes, 16).then(bytes => {
        eq(returned, true, 'randomBytes(n, callback) calls back later');
        eq(Buffer.isBuffer(bytes) && bytes.length, 16, 'with a Buffer');
    });

    returned = true;
    await pending;

    eq((await call(crypto.randomBytes, 0)).length, 0, 'randomBytes(0, callback)');

    const filled = await call(crypto.randomFill, Buffer.alloc(16), 4, 8);

    eq(filled.subarray(0, 4).every(byte => byte === 0) && filled.subarray(12).every(byte => byte === 0), true,
        'randomFill() keeps to its window');
    eq(filled.subarray(4, 12).some(byte => byte !== 0), true, 'and fills it');
    eq((await call(crypto.randomFill, new Uint32Array(4))).some(word => word > 0xffff), true, 'randomFill() with only a callback');
    eq((await call(crypto.randomFill, Buffer.alloc(0))).length, 0, 'randomFill() of nothing');

    const picked = await call(crypto.randomInt, 10, 20);

    eq(picked >= 10 && picked < 20, true, 'randomInt(min, max, callback)');
    eq(await call(crypto.randomInt, 1), 0, 'randomInt(1, callback)');

    // PBKDF2 is the slow one: it runs off the loop, and the loop keeps turning.
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 1);
    const started = Date.now();
    const slow = call(crypto.pbkdf2, 'password', 'salt', 150000, 32, 'sha256');

    returned = false;
    setImmediate(() => { returned = true; });

    const key = await slow;

    clearInterval(ticker);
    eq(hex(key), hex(crypto.pbkdf2Sync('password', 'salt', 150000, 32, 'sha256')), 'pbkdf2() agrees with pbkdf2Sync()');
    eq(Buffer.isBuffer(key), true, 'and gives a Buffer');
    eq(returned, true, 'after the loop has turned');

    // On one core the loop only gets a look in when the scheduler says so; the
    // claim is that it was not held for the whole derivation.
    if (Date.now() - started > 40) {
        eq(ticks > 0, true, `timers ran while PBKDF2 worked (${ticks} in ${Date.now() - started} ms)`);
    }

    // What a callback throws is the program's to catch, and what it queues runs
    // before anything else does.
    const thrown = [];
    const onUncaught = err => thrown.push(err.message);
    const order = [];
    const throwing = (name, start) => new Promise(resolve => start(() => {
        setImmediate(resolve);

        throw new Error(`from ${name}`);
    }));

    process.on('uncaughtException', onUncaught);
    await Promise.all([
        throwing('randomBytes', callback => crypto.randomBytes(8, callback)),
        throwing('pbkdf2', callback => crypto.pbkdf2('p', 's', 10, 8, 'sha1', callback)),
        throwing('hkdf', callback => crypto.hkdf('sha1', 'k', 's', 'i', 8, callback))
    ]);
    process.removeListener('uncaughtException', onUncaught);
    eq(thrown.sort().join(), 'from hkdf,from pbkdf2,from randomBytes', 'a callback that throws is an uncaught exception');

    await new Promise(resolve => crypto.pbkdf2('p', 's', 10, 8, 'sha1', () => {
        setImmediate(() => { order.push('immediate'); resolve(); });
        process.nextTick(() => order.push('tick'));
        Promise.resolve().then(() => order.push('promise'));
    }));
    eq(order.join(), 'tick,promise,immediate', 'ticks and promise jobs follow a pbkdf2() callback at once');

    eq(hex(await call(crypto.pbkdf2, 'password', 'salt', 4096, 20, 'sha1')),
        '4b007901b765489abead49d926f721d065a429c1', 'pbkdf2(), RFC 6070');

    // More at once than there are threads, each with its own inputs, some of
    // which are let go of before the work is done.
    const many = await Promise.all(Array.from({ length: 12 }, (_, n) => {
        let password = Buffer.from(`password ${n}`);
        const derived = call(crypto.pbkdf2, password, `salt ${n}`, 500 + n, 16 + n, 'sha512');

        password.fill(0);
        password = null;

        return derived;
    }));

    eq(many.every((bytes, n) => hex(bytes) === hex(crypto.pbkdf2Sync(`password ${n}`, `salt ${n}`, 500 + n, 16 + n, 'sha512'))),
        true, 'twelve at once, each its own');

    try {
        crypto.pbkdf2('p', 's', 1, 8, 'no-such-digest', () => {});
        eq('returned', 'threw', 'pbkdf2() with an unknown digest');
    } catch (err) {
        eq(err.code, 'ERR_CRYPTO_INVALID_DIGEST', 'pbkdf2() refuses an unknown digest at the call');
    }

    const derived = await call(crypto.hkdf, 'sha256', Buffer.alloc(22, 0x0b),
        Buffer.from('000102030405060708090a0b0c', 'hex'), Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex'), 42);

    eq(derived instanceof ArrayBuffer, true, 'hkdf() gives an ArrayBuffer');
    eq(hex(derived), '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865', 'hkdf(), RFC 5869');

    try {
        crypto.hkdf('sha256', 'key', 'salt', 'info', 255 * 32 + 1, () => {});
        eq('returned', 'threw', 'hkdf() asked for too much');
    } catch (err) {
        eq(err.code, 'ERR_CRYPTO_INVALID_KEYLEN', 'hkdf() refuses too much at the call');
    }

    // A Hash is a stream: written to, it gives one chunk, the digest.
    const piped = crypto.createHash('sha256');

    piped.setEncoding('hex');
    piped.write('a');
    piped.end('bc');
    eq(await new Promise(resolve => piped.on('data', resolve)), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        'a Hash written to as a stream');

    const file = path.join(os.tmpdir(), `t2-crypto-${process.pid}`);
    const contents = crypto.randomBytes(300000);

    fs.writeFileSync(file, contents);

    try {
        const chunks = [];

        await new Promise((resolve, reject) => {
            fs.createReadStream(file, { highWaterMark: 7919 })
                .pipe(crypto.createHash('sha1'))
                .pipe(new Writable({
                    write(chunk, encoding, done) {
                        chunks.push(chunk);
                        done();
                    }
                }))
                .on('finish', resolve)
                .on('error', reject);
        });

        eq(chunks.length, 1, 'a file piped through a Hash comes out as one chunk');
        eq(hex(chunks[0]), crypto.hash('sha1', contents), 'which is its digest');
    } finally {
        fs.unlinkSync(file);
    }

    const mac = crypto.createHmac('sha256', 'Jefe');

    mac.end('what do ya want for nothing?');
    eq(hex(mac.read()), '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843', 'an Hmac as a stream');

    // Used as a stream and then asked directly, a Hash answers both ways.
    const both = crypto.createHash('md5');

    both.end('abc');
    eq(hex(both.read()), '900150983cd24fb0d6963f7d28e17f72', 'a Hash read as a stream');
}

main().then(() => {
    console.log(fail === 0 ? 'CRYPTO: all pass' : `CRYPTO: ${fail} FAILURES`);
    process.exitCode = fail === 0 ? 0 : 1;
}, err => {
    console.log('CRYPTO: threw ->', err && err.stack ? err.stack : err);
    process.exitCode = 1;
});
