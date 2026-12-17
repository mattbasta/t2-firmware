// node:https — node:http over node:tls, and what its Agent makes of sessions.
//
// Differential: every assertion must hold on stock Node as well.
//
//   runtime/test/run.sh <node>        # this runtime
//   node runtime/test/https.js        # the reference
//
// What is in a request, and who trusts whom, are test/http.js and test/tls.js.

'use strict';

const fs = require('fs');
const https = require('https');
const net = require('net');
const path = require('path');

let fail = 0;
const eq = (actual, expected, label) => {
    if (String(actual) !== String(expected)) {
        fail++;
        console.log('FAIL', label, '->', actual, '!=', expected);
    }
};

const pem = name => fs.readFileSync(path.join(__dirname, 'keys', `${name}.pem`));
const ca = pem('root');
const identity = { cert: pem('server'), key: pem('server-key') };

async function withServer(options, handler, body) {
    const server = https.createServer({ ...identity, ...options }, handler);

    server.on('tlsClientError', () => {});
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

    try {
        await body(server.address().port, server);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
}

function fetchOnce(options, payload) {
    return new Promise((resolve, reject) => {
        const req = https.request({ host: '127.0.0.1', servername: 'localhost', ca, ...options }, res => {
            const chunks = [];
            const { authorized } = res.socket;
            const reused = res.socket.isSessionReused(); // there is no socket later

            res.on('data', chunk => chunks.push(chunk));
            res.on('error', reject);
            res.on('end', () => resolve({ res, req, authorized, reused, body: Buffer.concat(chunks).toString() }));
        });

        req.on('error', reject);
        req.end(payload);
    });
}

const failure = promise => promise.then(() => 'no error', err => err.code);

async function requests() {
    await withServer({}, (req, res) => {
        if (req.url === '/echo') {
            req.pipe(res);
        } else {
            res.setHeader('X-Encrypted', String(req.socket.encrypted));
            res.end(`${req.method} ${req.url} ${req.headers.host}`);
        }
    }, async port => {
        const simple = await fetchOnce({ port, path: '/a' });

        eq(simple.res.statusCode, 200, 'status');
        eq(simple.res.headers['x-encrypted'], 'true', 'req.socket is a TLSSocket');
        eq(simple.body, `GET /a 127.0.0.1:${port}`, 'body');
        eq(simple.authorized, true, 'res.socket.authorized');

        const payload = 'a good deal of text, '.repeat(20000);
        const { body } = await fetchOnce({ port, path: '/echo', method: 'POST' }, payload);

        eq(body === payload, true, 'a lot of data there and back');

        const got = await new Promise((resolve, reject) => {
            https.get(`https://localhost:${port}/by-url`, { ca, family: 4 }, res => {
                res.setEncoding('utf8');
                res.on('data', resolve);
            }).on('error', reject);
        });

        eq(got, `GET /by-url localhost:${port}`, 'https.get with a URL');

        const many = await Promise.all(Array.from({ length: 10 }, (_, i) => fetchOnce({ port, path: `/${i}` })));

        eq(many.every((each, i) => each.body.startsWith(`GET /${i} `)), true, 'ten at once');

        eq(await failure(fetchOnce({ port, ca: undefined })), 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'not trusted');
        eq(await failure(fetchOnce({ port, servername: 'other.example' })), 'ERR_TLS_CERT_ALTNAME_INVALID', 'another name');
        eq((await fetchOnce({ port, ca: undefined, rejectUnauthorized: false })).res.statusCode, 200, 'rejectUnauthorized');
    });

    eq(https.globalAgent.protocol, 'https:', 'globalAgent');
    eq(https.globalAgent.defaultPort, 443, 'defaultPort');
}

async function agents() {
    await withServer({}, (req, res) => res.end(String(req.socket.remotePort)), async port => {
        const keep = new https.Agent({ keepAlive: true, maxSockets: 1 });
        const first = await fetchOnce({ port, agent: keep });
        const second = await fetchOnce({ port, agent: keep });

        eq(second.req.reusedSocket, true, 'keepAlive');
        eq(second.body, first.body, 'the same connection');

        // Trusting somebody else is not something to do on the same connection.
        eq(await failure(fetchOnce({ port, agent: keep, ca: pem('stranger') })), 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
            'another ca is another connection');
        keep.destroy();

        const agent = new https.Agent({ keepAlive: false });

        eq((await fetchOnce({ port, agent })).reused, false, 'a first session');
        await new Promise(setImmediate);
        eq((await fetchOnce({ port, agent })).reused, true, 'the agent keeps it for the next');
        agent.destroy();
    });
}

async function clientCertificates() {
    await withServer({ ca, requestCert: true }, (req, res) => res.end(req.socket.getPeerCertificate().subject.CN),
        async port => {
            const { body } = await fetchOnce({ port, cert: pem('client'), key: pem('client-key') });

            eq(body, 'a client', 'a client with a certificate');
            eq(await failure(fetchOnce({ port })) === 'no error', false, 'and one without');
        });
}

async function trouble() {
    await withServer({}, (req, res) => {
        res.writeHead(200, { 'Content-Length': 100 });
        res.write('not all of it', () => req.socket.destroy());
    }, async port => eq(await failure(fetchOnce({ port })), 'ECONNRESET', 'cut off'));

    // A server that does not speak TLS at all.
    const plain = net.createServer(socket => {
        socket.on('error', () => {});
        socket.resume();
        socket.end('HTTP/1.1 200 OK\r\n\r\n');
    });

    await new Promise(resolve => plain.listen(0, '127.0.0.1', resolve));
    eq(await failure(fetchOnce({ port: plain.address().port })), 'EPROTO', 'a server without TLS');
    await new Promise(resolve => plain.close(resolve));

    await withServer({}, () => {}, async port => {
        const req = https.get({ host: '127.0.0.1', port, servername: 'localhost', ca, timeout: 50 });
        const ended = new Promise(resolve => req.on('error', resolve));

        await new Promise(resolve => req.on('timeout', resolve));
        req.destroy();
        eq((await ended).code, 'ECONNRESET', 'timeout');
    });
}

// Running out of things to do before the end is a failure too.
process.exitCode = 1;

(async () => {
    for (const each of [requests, agents, clientCertificates, trouble]) {
        try {
            await each();
        } catch (err) {
            fail++;
            console.log(`FAIL ${each.name} threw`, err);
        }
    }

    console.log(fail ? `HTTPS: ${fail} FAILURES` : 'HTTPS: all pass');
    process.exitCode = fail ? 1 : 0;
})();
