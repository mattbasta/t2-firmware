// node:tls — servers, clients, and whom each of them trusts.
//
// Differential: every assertion must hold on stock Node as well, except the
// ones under "differences", which say what Node does instead.
//
//   runtime/test/run.sh <node>        # this runtime
//   node runtime/test/tls.js          # the reference
//
// Node's own tls tests are the larger half of this; see test/node-suite. The
// certificates are from test/keys/generate.sh.

'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const tls = require('tls');
const { Duplex } = require('stream');

let fail = 0;
const eq = (actual, expected, label) => {
    if (String(actual) !== String(expected)) {
        fail++;
        console.log('FAIL', label, '->', actual, '!=', expected);
    }
};

const ours = !process.versions.v8;
const pem = name => fs.readFileSync(path.join(__dirname, 'keys', `${name}.pem`));
const identity = name => ({ cert: pem(name), key: pem(`${name}-key`) });

const ca = pem('root');
const server = { cert: pem('server'), key: pem('server-key') };
const VERSIONS = ['TLSv1.2', 'TLSv1.3'];

// Both ends of one connection, with the first thing that went wrong at either.
// `body` gets both sockets once both are secure.
async function pair(serverOptions, clientOptions, body = () => {}) {
    const result = { server: {}, client: {} };
    const listener = tls.createServer({ ...server, ...serverOptions });
    const accepted = new Promise(resolve => {
        listener.on('secureConnection', socket => {
            result.server.socket = socket;
            socket.on('error', err => { result.server.error ??= err; });
            resolve(socket);
        });
        listener.on('tlsClientError', err => {
            result.server.error ??= err;
            resolve(null);
        });
    });

    for (const [name, context] of serverOptions.contexts ?? []) {
        listener.addContext(name, context);
    }

    for (const [event, fn] of Object.entries(serverOptions.on ?? {})) {
        listener.on(event, fn);
    }

    await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));

    const client = tls.connect({
        port: listener.address().port, host: '127.0.0.1', servername: 'localhost', ca, ...clientOptions
    });
    const closed = new Promise(resolve => client.on('close', resolve));

    result.client.socket = client;
    client.on('error', err => { result.client.error ??= err; });

    await Promise.race([closed, new Promise(resolve => client.on('secureConnect', resolve))]);

    const peer = await accepted;

    try {
        if (peer && !client.destroyed) {
            result.value = await body(client, peer, result);
        }
    } finally {
        client.destroy();
        peer?.destroy();
        await closed;
        await new Promise(resolve => listener.close(resolve));
    }

    return result;
}

const everything = socket => new Promise((resolve, reject) => {
    const chunks = [];

    socket.on('data', chunk => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks)));
    socket.on('error', reject);
});

const next = (emitter, event) => new Promise(resolve => emitter.once(event, (...args) => resolve(args)));

async function talking() {
    for (const version of VERSIONS) {
        const only = { minVersion: version, maxVersion: version };

        await pair(only, {}, async (client, peer) => {
            eq(client.authorized, true, `${version}: authorized`);
            eq(client.encrypted, true, `${version}: encrypted`);
            eq(client.getProtocol(), version, `${version}: getProtocol`);
            eq(peer.getProtocol(), version, `${version}: getProtocol on the server`);
            eq(client.getCipher().name, peer.getCipher().name, `${version}: both have the same cipher`);
            eq(peer.servername, 'localhost', `${version}: servername`);
            eq(client.isSessionReused(), false, `${version}: a new session`);

            const key = client.exportKeyingMaterial(32, 'label', Buffer.from('context'));

            eq(key.length, 32, `${version}: exportKeyingMaterial`);
            eq(key.equals(peer.exportKeyingMaterial(32, 'label', Buffer.from('context'))), true,
                `${version}: exportKeyingMaterial is the same at both ends`);

            // More than one record, and more than any buffer on the way.
            const big = Buffer.alloc(700000, 'all sorts of things ');

            peer.pipe(peer);
            client.end(big);

            const echoed = await everything(client);

            eq(echoed.equals(big), true, `${version}: a lot of data there and back`);
        });

        await pair(only, {}, async (client, peer) => {
            const received = everything(client);

            for (let i = 0; i < 500; i++) {
                peer.write(`${i},`);
            }

            peer.end();
            eq((await received).toString().split(',').length, 501, `${version}: a lot of small writes`);
        });

        // One end is over, and the other goes on.
        await pair({ ...only, allowHalfOpen: true }, { allowHalfOpen: true }, async (client, peer) => {
            const question = everything(peer);

            client.end('question');
            peer.end(`answer to ${await question}`);
            eq(await everything(client), 'answer to question', `${version}: half open`);
        });

        // Neither end waits for the other to have finished the handshake.
        await pair(only, {}, async client => {
            eq(client.bufferSize, 0, `${version}: bufferSize`);
            client.write('abc');
            eq(client.bufferSize, 3, `${version}: bufferSize counts what was written`);
            await new Promise(resolve => client.write('d', resolve));
            eq(client.bufferSize, 0, `${version}: and what was sent no more`);
        });
    }

    await pair({}, { maxVersion: 'TLSv1.2' }, client => eq(client.getProtocol(), 'TLSv1.2', 'the lower version wins'));
    await pair({ maxVersion: 'TLSv1.2', ciphers: 'ECDHE-RSA-AES256-GCM-SHA384' }, {},
        client => eq(client.getCipher().name, 'ECDHE-RSA-AES256-GCM-SHA384', 'ciphers'));
    await pair(identity('server-ec'), { servername: 'a.wild.example' },
        client => eq(client.authorized, true, 'a certificate with an EC key'));
    await pair({ key: [{ pem: pem('server-key-encrypted'), passphrase: 'open-sesame' }] }, {},
        client => eq(client.authorized, true, 'an encrypted key'));

    const mismatch = await pair({ minVersion: 'TLSv1.3' }, { maxVersion: 'TLSv1.2' });

    eq(mismatch.server.error.code, 'ERR_SSL_UNSUPPORTED_PROTOCOL', 'no version in common, at the server');
    eq(mismatch.client.error.code, 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', 'no version in common, at the client');

    const ciphers = await pair({ maxVersion: 'TLSv1.2', ciphers: 'ECDHE-RSA-AES256-GCM-SHA384' },
        { ciphers: 'ECDHE-RSA-AES128-GCM-SHA256', maxVersion: 'TLSv1.2' });

    eq(ciphers.server.error.code, 'ERR_SSL_NO_SHARED_CIPHER', 'no cipher in common');
}

async function trust() {
    for (const version of VERSIONS) {
        const refused = async (label, expected, serverOptions, clientOptions) => {
            const only = { minVersion: version, maxVersion: version };
            const strict = await pair({ ...only, ...serverOptions }, clientOptions);

            eq(strict.client.error?.code, expected, `${version}: ${label}`);

            await pair({ ...only, ...serverOptions }, { ...clientOptions, rejectUnauthorized: false }, client => {
                eq(client.authorized, false, `${version}: ${label}, let through`);
                eq(client.authorizationError?.code ?? client.authorizationError, expected,
                    `${version}: ${label}, authorizationError`);
            });
        };

        await refused('signed by itself', 'DEPTH_ZERO_SELF_SIGNED_CERT', identity('stranger'), {});
        await refused('expired', 'CERT_HAS_EXPIRED', identity('expired'), {});
        await refused('an issuer is missing', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', { cert: pem('server-only') }, {});
        await refused('nobody to trust', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', {}, { ca: undefined });
        await refused('another root', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', {}, { ca: pem('stranger') });
        await refused('trusted up to a certificate that is no root', 'UNABLE_TO_GET_ISSUER_CERT', {}, { ca: pem('middle') });
        await refused('another name', 'ERR_TLS_CERT_ALTNAME_INVALID', {}, { servername: 'other.example' });
        await refused('a wildcard is for one level', 'ERR_TLS_CERT_ALTNAME_INVALID', identity('server-ec'),
            { servername: 'a.b.wild.example' });
        await refused('checkServerIdentity', 'MINE', {},
            { checkServerIdentity: () => Object.assign(new Error('mine'), { code: 'MINE' }) });
    }

    await pair({ cert: pem('server-only'), ca: pem('middle') }, {},
        client => eq(client.authorized, true, "a server's ca completes its chain"));
    await pair({}, { ca: pem('middle'), allowPartialTrustChain: true },
        client => eq(client.authorized, true, 'allowPartialTrustChain'));
    await pair(identity('stranger'), { ca: pem('stranger') },
        client => eq(client.authorized, true, 'signed by itself, and trusted'));

    await pair({}, { servername: 'server.example' }, client => {
        const peer = client.getPeerCertificate(true);

        eq(peer.subject.CN, 'server.example', 'subject');
        eq(peer.issuer.CN, 'T2 test middle', 'issuer');
        eq(peer.subjectaltname, 'DNS:localhost, DNS:server.example, IP Address:127.0.0.1, IP Address:0:0:0:0:0:0:0:1',
            'subjectaltname');
        eq(peer.valid_to, 'Dec 31 23:59:59 2099 GMT', 'valid_to');
        eq(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(peer.fingerprint256), true, 'fingerprint256');
        eq(peer.bits, 2048, 'bits');
        eq(peer.issuerCertificate.subject.CN, 'T2 test middle', 'issuerCertificate');
        eq(peer.issuerCertificate.issuerCertificate.subject.CN, 'T2 test root', 'the root is found, not sent');
    });

    eq(tls.checkServerIdentity('localhost', { subject: {}, subjectaltname: 'DNS:localhost' }), undefined,
        'tls.checkServerIdentity');
}

async function clients() {
    const asks = { ca, requestCert: true };

    for (const version of VERSIONS) {
        const only = { minVersion: version, maxVersion: version };

        await pair({ ...asks, ...only }, identity('client'), (client, peer) => {
            eq(peer.authorized, true, `${version}: a client with a certificate`);
            eq(peer.getPeerCertificate().subject.CN, 'a client', `${version}: the client's certificate`);
        });

        const refused = async (label, code, clientOptions, serverOptions) => {
            // With TLS 1.3 the client is done before the server has looked.
            const result = await pair({ ...asks, ...only, ...serverOptions }, clientOptions,
                client => client.destroyed || next(client, 'close'));

            eq(result.server.socket, undefined, `${version}: ${label}: no connection`);
            eq(result.server.error !== undefined, true, `${version}: ${label}: tlsClientError`);

            if (code) {
                eq(result.server.error.code, code, `${version}: ${label}`);
            }
        };

        await refused('a client with none', 'ERR_SSL_PEER_DID_NOT_RETURN_A_CERTIFICATE', {});
        await refused('a client from elsewhere', null, identity('stranger'));
        await refused('a revoked client', null, identity('revoked'), { crl: pem('revoked-list') });

        await pair({ ...asks, ...only, crl: pem('revoked-list') }, identity('client'),
            (client, peer) => eq(peer.authorized, true, `${version}: a client that is not on the list`));

        for (const [label, options, error] of [
            ['none', {}, 'UNABLE_TO_GET_ISSUER_CERT'],
            ['stranger', identity('stranger'), 'DEPTH_ZERO_SELF_SIGNED_CERT'],
            ['revoked', identity('revoked'), 'CERT_REVOKED']
        ]) {
            await pair({ ...asks, ...only, crl: pem('revoked-list'), rejectUnauthorized: false }, options,
                (client, peer) => {
                    eq(peer.authorized, false, `${version}: ${label}, let through`);
                    eq(peer.authorizationError, error, `${version}: ${label}, authorizationError`);
                });
        }
    }
}

async function names() {
    const wild = ['*.wild.example', identity('server-ec')];

    for (const version of VERSIONS) {
        const only = { minVersion: version, maxVersion: version };

        for (const [asked, CN] of [['a.wild.example', 'wild.example'], ['server.example', 'server.example']]) {
            await pair({ ...only, contexts: [wild] }, { servername: asked }, (client, peer) => {
                eq(client.getPeerCertificate().subject.CN, CN, `${version}: addContext, ${asked}`);
                eq(peer.servername, asked, `${version}: servername, ${asked}`);
            });
        }

        await pair({
            ...only,
            SNICallback: (name, callback) => setTimeout(
                () => callback(null, name === 'b.wild.example' ? tls.createSecureContext(wild[1]) : null), 10)
        }, { servername: 'b.wild.example' },
        client => eq(client.authorized, true, `${version}: SNICallback can take its time`));

        const failed = await pair({ ...only, SNICallback: (name, callback) => callback(new Error('no such name')) }, {});

        eq(failed.server.error.message, 'no such name', `${version}: SNICallback with an error`);

        await pair({ ...only, ALPNProtocols: ['b', 'a'] }, { ALPNProtocols: ['a', 'b'] }, (client, peer) => {
            eq(client.alpnProtocol, 'b', `${version}: ALPN, the server chooses`);
            eq(peer.alpnProtocol, 'b', `${version}: ALPN at the server`);
        });
        await pair({ ...only, ALPNCallback: ({ protocols }) => protocols[1] }, { ALPNProtocols: ['x', 'y'] },
            client => eq(client.alpnProtocol, 'y', `${version}: ALPNCallback`));
        await pair({ ...only, ALPNProtocols: ['a'] }, {},
            client => eq(client.alpnProtocol, false, `${version}: no ALPN`));

        const none = await pair({ ...only, ALPNProtocols: ['a'] }, { ALPNProtocols: ['z'] });

        eq(none.client.error.code, 'ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL', `${version}: no protocol in common`);
    }

    // A certificate for a name does not bring the default versions with it.
    const old = await pair({ minVersion: 'TLSv1.3', contexts: [wild] },
        { servername: 'a.wild.example', maxVersion: 'TLSv1.2' });

    eq(old.client.error.code, 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', "addContext keeps the server's minVersion");
}

// Connects once, and again with the session it got.
async function resumption() {
    for (const version of VERSIONS) {
        const stored = new Map();
        const keepers = {
            newSession: (id, data, callback) => { stored.set(id.toString('hex'), data); callback(); },
            resumeSession: (id, callback) => setImmediate(callback, null, stored.get(id.toString('hex')) ?? null)
        };
        const { SSL_OP_NO_TICKET } = require('constants');

        for (const [label, options, expected] of [
            ['a ticket', {}, true],
            ['another name', { contexts: [['*.wild.example', identity('server-ec')]], second: 'a.wild.example' }, false],
            ['a certificate is wanted now', { second: 'localhost', verifying: true }, false],
            ...(version === 'TLSv1.2' ? [['sessions kept by the program', { on: keepers, secureOptions: SSL_OP_NO_TICKET }, true]] : [])
        ]) {
            const { second = 'localhost', verifying = false, ...rest } = options;
            const ticketKeys = Buffer.alloc(48, 7);
            const settings = { minVersion: version, maxVersion: version, ticketKeys, sessionIdContext: 'same', ...rest };
            let session;

            await pair(settings, {}, async (client, peer) => {
                client.on('session', each => { session = each; });
                peer.end('x');
                await everything(client);
                session ??= client.getSession();
            });

            eq(Buffer.isBuffer(session), true, `${version}: ${label}: there is a session`);
            await pair({ ...settings, ...verifying && { ca, requestCert: true } },
                { session, servername: second, ...verifying && identity('client') }, (client, peer) => {
                    eq(client.isSessionReused(), expected, `${version}: ${label}`);
                    eq(peer.isSessionReused(), expected, `${version}: ${label}, at the server`);
                    eq(client.authorized, true, `${version}: ${label}, and it is still who it was`);

                    if (verifying) {
                        eq(peer.getPeerCertificate().subject.CN, 'a client', `${version}: ${label}, and has it`);
                    }
                });
        }

        // What was not trusted does not become so by being resumed.
        let session;

        const settings = { ...identity('stranger'), minVersion: version, maxVersion: version, ticketKeys: Buffer.alloc(48, 9) };

        await pair(settings, { rejectUnauthorized: false }, async (client, peer) => {
            client.on('session', each => { session = each; });
            peer.end('x');
            await everything(client);
            session ??= client.getSession();
        });

        const again = await pair(settings, { session });

        eq(again.client.error?.code, 'DEPTH_ZERO_SELF_SIGNED_CERT', `${version}: a session is no way round a check`);
    }
}

async function plumbing() {
    // Over something that is not a socket.
    const ends = [];

    for (let i = 0; i < 2; i++) {
        ends.push(new Duplex({
            read() {},
            write(chunk, encoding, callback) {
                ends[1 - i].push(chunk);
                callback();
            },
            final(callback) {
                ends[1 - i].push(null);
                callback();
            }
        }));
    }

    const inner = new tls.TLSSocket(ends[0], { isServer: true, secureContext: tls.createSecureContext(server) });
    const outer = tls.connect({ socket: ends[1], servername: 'localhost', ca });

    inner.end('through a Duplex');
    eq(await everything(outer), 'through a Duplex', 'over a Duplex');
    eq(outer.authorized, true, 'over a Duplex: authorized');

    // STARTTLS: a connection that begins without.
    const listener = net.createServer(socket => {
        socket.write('ready');
        socket.once('data', () => {
            socket.write('go ahead');

            const secure = new tls.TLSSocket(socket, { isServer: true, secureContext: tls.createSecureContext(server) });

            secure.on('data', chunk => secure.end(`got ${chunk}`));
        });
    });

    await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));

    const { port } = listener.address();
    const plain = net.connect(port, '127.0.0.1');

    await next(plain, 'data');
    plain.write('STARTTLS');
    await next(plain, 'data');

    const upgraded = tls.connect({ socket: plain, servername: 'localhost', ca });

    upgraded.write('hello'); // before there is anyone to send it to
    eq(await everything(upgraded), 'got hello', 'a connection that becomes secure');
    await new Promise(resolve => listener.close(resolve));

    // Clients that are not.
    const secure = tls.createServer(server, () => {});

    await new Promise(resolve => secure.listen(0, '127.0.0.1', resolve));

    const says = async bytes => {
        const error = next(secure, 'tlsClientError');
        const socket = net.connect(secure.address().port, '127.0.0.1');

        socket.on('error', () => {});
        socket.end(bytes);

        const [err] = await error;

        socket.destroy();

        return err.code;
    };

    eq(await says('GET / HTTP/1.1\r\n\r\n'), 'ERR_SSL_HTTP_REQUEST', 'a client that speaks HTTP');
    eq(await says(''), 'ECONNRESET', 'a client that says nothing');
    eq(await says(Buffer.from([22, 3, 1, 0, 200, 1])), 'ECONNRESET', 'a client that stops half way');
    eq(/^ERR_SSL_/.test(await says(Buffer.alloc(64, 0xff))), true, 'a client that makes no sense');
    await new Promise(resolve => secure.close(resolve));

    // The connection goes, with nothing to say that was all.
    await pair({}, {}, async (client, peer) => {
        const ended = next(client, 'end');

        client.resume();
        peer.write('part');
        await next(client, 'data');
        peer._parent?.destroy();
        peer.destroy();
        await ended;
        eq(client.readableEnded, true, 'a connection that is cut off ends');
    });
}

function settings() {
    const code = fn => {
        try {
            fn();
        } catch (err) {
            return err.code;
        }

        return 'nothing thrown';
    };

    eq(code(() => tls.createSecureContext({ cert: 'no' })), 'ERR_OSSL_PEM_NO_START_LINE', 'a bad certificate');
    eq(code(() => tls.createSecureContext({ key: 'no' })), 'ERR_OSSL_UNSUPPORTED', 'a bad key');
    eq(code(() => tls.createSecureContext({ cert: pem('client'), key: pem('server-ec-key') })),
        'ERR_OSSL_X509_KEY_VALUES_MISMATCH', "somebody else's key");
    eq(code(() => tls.createSecureContext({ key: pem('server-key-encrypted'), passphrase: 'x' })),
        'ERR_OSSL_BAD_DECRYPT', 'a bad passphrase');
    eq(code(() => tls.createSecureContext({ ciphers: 'nonsense' })), 'ERR_SSL_NO_CIPHER_MATCH', 'bad ciphers');
    eq(code(() => tls.createSecureContext({ minVersion: 'TLSv9' })), 'ERR_TLS_INVALID_PROTOCOL_VERSION', 'a bad version');
    eq(code(() => tls.createSecureContext({ minVersion: 'TLSv1.3', secureProtocol: 'TLSv1_2_method' })),
        'ERR_TLS_PROTOCOL_VERSION_CONFLICT', 'two ways to say it');

    eq(tls.DEFAULT_MIN_VERSION, 'TLSv1.2', 'DEFAULT_MIN_VERSION');
    eq(tls.DEFAULT_MAX_VERSION, 'TLSv1.3', 'DEFAULT_MAX_VERSION');
    eq(tls.rootCertificates.length > 100, true, 'rootCertificates');
    eq(tls.rootCertificates.every(each => each.startsWith('-----BEGIN CERTIFICATE-----\n')), true, 'in PEM');
    eq(tls.getCiphers().includes('ecdhe-rsa-aes128-gcm-sha256'), true, 'getCiphers');
}

async function differences() {
    if (!ours) {
        return;
    }

    const message = fn => {
        try {
            fn();
        } catch (err) {
            return err.message;
        }

        return 'nothing thrown';
    };

    // Node has an old OpenSSL's worth of things we do not. Each says so.
    eq(/TLSv1.2 and TLSv1.3 only/.test(message(() => tls.createSecureContext({ maxVersion: 'TLSv1.1' }))), true,
        'old versions');
    eq(/as PEM/.test(message(() => tls.createSecureContext({ pfx: Buffer.alloc(8) }))), true, 'PFX');
    await pair({}, { maxVersion: 'TLSv1.2' }, async client => {
        const err = await new Promise(resolve => client.renegotiate({}, resolve));

        eq(err?.code, 'ERR_TLS_RENEGOTIATION_UNSUPPORTED', 'renegotiation');
    });

    // OpenSSL takes a certificate for clients only, and lets the clients object.
    const wrong = await pair(identity('client'), {});

    eq(wrong.server.error?.code, 'ERR_SSL_NO_SHARED_CIPHER', 'a server with a certificate for clients');
}

// Running out of things to do before the end is a failure too.
process.exitCode = 1;

(async () => {
    for (const each of [talking, trust, clients, names, resumption, plumbing, settings, differences]) {
        try {
            await each();
        } catch (err) {
            fail++;
            console.log(`FAIL ${each.name} threw`, err);
        }
    }

    console.log(fail ? `TLS: ${fail} FAILURES` : 'TLS: all pass');
    process.exitCode = fail ? 1 : 0;
})();
