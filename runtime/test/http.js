// node:http — server, client and the parser between them.
//
// Differential: every assertion must hold on stock Node as well, except the
// ones under "differences", which say what Node does instead.
//
//   runtime/test/run.sh <node>        # this runtime
//   node runtime/test/http.js         # the reference
//
// Node's own http tests are the larger half of this; see test/node-suite.

'use strict';

const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

let fail = 0;
const eq = (actual, expected, label) => {
    if (String(actual) !== String(expected)) {
        fail++;
        console.log('FAIL', label, '->', actual, '!=', expected);
    }
};

const ours = !process.versions.v8;

async function withServer(options, handler, body) {
    const server = http.createServer(options, handler);

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

    try {
        await body(server.address().port, server);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
}

// One request, with whatever came back.
function fetchOnce(options, payload) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', ...options }, res => {
            const chunks = [];

            res.on('data', chunk => chunks.push(chunk));
            res.on('error', reject);
            res.on('end', () => resolve({ res, req, body: Buffer.concat(chunks).toString() }));
        });

        req.on('error', reject);
        req.end(payload);
    });
}

// Bytes straight down a socket, and everything that comes back.
function raw(port, text, { end = false } = {}) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1');
        const chunks = [];

        socket.on('data', chunk => chunks.push(chunk));
        socket.on('error', reject);
        socket.on('close', () => resolve(Buffer.concat(chunks).toString('latin1')));
        socket.write(text, 'latin1');

        if (end) {
            socket.end();
        }
    });
}

const echo = (req, res) => {
    const chunks = [];

    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
        res.setHeader('X-Method', req.method);
        res.setHeader('X-URL', req.url);
        res.end(Buffer.concat(chunks));
    });
};

async function basics() {
    await withServer({}, echo, async port => {
        const got = await fetchOnce({ port, path: '/a?b=c' });

        eq(got.res.statusCode, 200, 'GET status');
        eq(got.res.statusMessage, 'OK', 'GET status message');
        eq(got.res.headers['x-url'], '/a?b=c', 'GET url');
        eq(got.res.httpVersion, '1.1', 'http version');
        eq(/GMT$/.test(got.res.headers.date), true, 'a Date header is sent');

        const posted = await fetchOnce({ port, method: 'POST' }, 'payload');

        eq(posted.body, 'payload', 'POST body');

        const head = await fetchOnce({ port, method: 'HEAD' });

        eq(head.body, '', 'HEAD has no body');

        const big = 'x'.repeat(300 * 1024);

        eq((await fetchOnce({ port, method: 'PUT' }, big)).body.length, big.length, 'a body of many chunks');
    });
}

async function chunkedAndTrailers() {
    await withServer({}, (req, res) => {
        res.writeHead(201, 'Made Up', { 'Content-Type': 'text/plain', Trailer: 'X-Sum' });
        res.write('one,');
        setImmediate(() => {
            res.write('two');
            res.addTrailers({ 'X-Sum': '42' });
            res.end();
        });
    }, async port => {
        const { res, body } = await fetchOnce({ port });

        eq(res.statusCode, 201, 'writeHead status');
        eq(res.statusMessage, 'Made Up', 'writeHead reason');
        eq(res.headers['transfer-encoding'], 'chunked', 'chunked when the length is unknown');
        eq(body, 'one,two', 'chunks joined');
        eq(res.trailers['x-sum'], '42', 'trailers');
    });
}

async function keepAlive() {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    let connections = 0;

    await withServer({}, echo, async (port, server) => {
        server.on('connection', () => connections++);

        const first = await fetchOnce({ port, agent, path: '/1' });

        eq(first.res.headers.connection, 'keep-alive', 'keep-alive is offered');

        const rest = await Promise.all(['/2', '/3', '/4'].map(p => fetchOnce({ port, agent, path: p })));

        eq(rest.map(r => r.res.headers['x-url']).join(), '/2,/3,/4', 'queued requests each get their own answer');
        eq(connections, 1, 'over one connection');
        eq((await fetchOnce({ port, agent })).req.reusedSocket, true, 'reusedSocket');
    });

    agent.destroy();
}

async function parsing() {
    await withServer({}, (req, res) => {
        res.setHeader('Connection', 'close');
        res.end(JSON.stringify({ count: req.rawHeaders.length / 2, h: req.headers, url: req.url }));
    }, async port => {
        // Over 32 fields go to JS in batches.
        const many = Array.from({ length: 100 }, (_, i) => `X-${i}: ${i}\r\n`).join('');
        const reply = JSON.parse((await raw(port, `GET /many HTTP/1.1\r\nHost: x\r\n${many}\r\n`)).split('\r\n\r\n')[1]
            .replace(/^[^{]*|[^}]*$/g, ''));

        eq(reply.count, 101, 'a hundred headers');
        eq(reply.h['x-99'], '99', 'the last of them');
        eq(reply.url, '/many', 'the url survives batching');

        // Fed a byte at a time, the strings have to be put back together.
        const text = await new Promise((resolve, reject) => {
            const socket = net.connect(port, '127.0.0.1');
            const request = 'GET /slow HTTP/1.1\r\nHost: x\r\nX-Pad:   caf\xe9  \r\nCookie: a=1\r\nCookie: b=2\r\n\r\n';
            let i = 0;
            let out = '';

            socket.setNoDelay(true);
            socket.setEncoding('utf8');
            socket.on('error', reject);
            socket.on('data', chunk => { out += chunk; });
            socket.on('close', () => resolve(out));

            (function next() {
                if (i < request.length) {
                    socket.write(request[i++], 'latin1', () => setImmediate(next));
                }
            })();
        });

        const slow = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));

        eq(slow.url, '/slow', 'url a byte at a time');
        eq(slow.h['x-pad'], 'café', 'a header is Latin-1, and trimmed');
        eq(slow.h.cookie, 'a=1; b=2', 'cookies are joined');

        const pipelined = await raw(port,
            'GET /p1 HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\nGET /p2 HTTP/1.1\r\nHost: x\r\n\r\n');

        eq(pipelined.includes('"/p1"'), true, 'pipelined requests');

        eq((await raw(port, 'NONSENSE\r\n\r\n')).split('\r\n')[0], 'HTTP/1.1 400 Bad Request', 'not HTTP at all');
        eq((await raw(port, `GET / HTTP/1.1\r\nHost: x\r\nX: ${'y'.repeat(20000)}\r\n\r\n`)).split('\r\n')[0],
            'HTTP/1.1 431 Request Header Fields Too Large', 'headers past the limit');
    });

    // Strict by request: this runtime would let the version pass otherwise.
    await withServer({ insecureHTTPParser: false }, (req, res) => res.end(), async (port, server) => {
        const error = new Promise(resolve => server.on('clientError', (err, socket) => {
            socket.destroy();
            resolve(err);
        }));

        await raw(port, 'GET / HTTP/9.9\r\n\r\n');

        const err = await error;

        eq(err.code, 'HPE_INVALID_VERSION', 'clientError carries the parser code');
        eq(err.message.startsWith('Parse Error'), true, 'and its message');
        eq(typeof err.bytesParsed, 'number', 'and how far it got');
    });
}

async function upgradeAndContinue() {
    await withServer({}, echo, async (port, server) => {
        server.on('upgrade', (req, socket, head) => {
            socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n');
            socket.write(head);
            socket.pipe(socket);
        });

        await new Promise((resolve, reject) => {
            const req = http.request({ port, host: '127.0.0.1', headers: { Connection: 'Upgrade', Upgrade: 'echo' } });

            req.on('error', reject);
            req.on('upgrade', (res, socket) => {
                eq(res.statusCode, 101, 'upgrade status');
                socket.once('data', chunk => {
                    eq(chunk.toString(), 'ping', 'the upgraded socket is a plain one');
                    socket.end();
                    resolve();
                });
                socket.write('ping');
            });
            req.end();
        });

        await new Promise((resolve, reject) => {
            const req = http.request({ port, host: '127.0.0.1', method: 'POST', headers: { Expect: '100-continue' } });

            req.on('error', reject);
            req.on('continue', () => req.end('after'));
            req.on('response', res => {
                res.setEncoding('utf8');
                res.on('data', chunk => eq(chunk, 'after', '100-continue'));
                res.on('end', resolve);
            });
            req.flushHeaders();
        });
    });
}

async function failures() {
    const refused = await fetchOnce({ port: 1 }).catch(err => err);

    eq(refused.code, 'ECONNREFUSED', 'a refused connection is an error on the request');

    await withServer({}, (req, res) => {
        if (req.url === '/hang') {
            return;
        }

        res.writeHead(200, { 'Content-Length': 100 });
        res.write('partial');
        setTimeout(() => res.socket.destroy(), 20);
    }, async port => {
        const cut = await fetchOnce({ port }).catch(err => err);

        eq(cut.code, 'ECONNRESET', 'a response cut short');

        const hung = await new Promise(resolve => {
            const req = http.get({ port, host: '127.0.0.1', path: '/hang', timeout: 50 });

            req.on('timeout', () => req.destroy(new Error('gave up')));
            req.on('error', resolve);
        });

        eq(hung.message, 'gave up', 'timeout, then destroy');
    });

    let thrown;

    try {
        http.request({ path: '/with space' });
    } catch (err) {
        thrown = err;
    }

    eq(thrown && thrown.code, 'ERR_UNESCAPED_CHARACTERS', 'an unescaped path');
}

async function oddments() {
    const sockPath = path.join(os.tmpdir(), `t2-http-${process.pid}.sock`);
    const server = http.createServer(echo);

    await new Promise(resolve => server.listen(sockPath, resolve));

    const { res } = await fetchOnce({ socketPath: sockPath, path: '/unix' });

    eq(res.headers['x-url'], '/unix', 'over a Unix socket');
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));

    // Ticks and promise jobs queued by an I/O callback run before immediates.
    await withServer({}, (req, res) => {
        const order = [];

        setImmediate(() => {
            order.push('immediate');
            res.end(order.join());
        });
        Promise.resolve().then(() => order.push('promise'));
        process.nextTick(() => order.push('tick'));
    }, async port => {
        eq((await fetchOnce({ port })).body, 'tick,promise,immediate', 'order within a request handler');
    });
}

// What this runtime does on purpose that Node does not.
async function differences() {
    if (!ours) {
        return;
    }

    const loose = 'GET /loose HTTP/1.1\nHost: x\n\n';
    const handler = (req, res) => {
        res._headers = { 'X-Old': 'yes' };
        res.setHeader('X-Names', Object.keys(res._headerNames).join());
        res.shouldKeepAlive = false;
        res.writeHeader(200);
        res.end(req.url);
    };

    await withServer({}, handler, async port => {
        const reply = await raw(port, loose);

        eq(/^HTTP\/1.1 200/.test(reply) && reply.includes('/loose'), true, 'bare newlines are accepted by default (Node: 400)');
        eq(/X-Old: yes/.test(reply), true, 'res._headers can be assigned (Node: gone in v24)');
        eq(/X-Names: x-old/.test(reply), true, 'res._headerNames');
    });

    await withServer({ insecureHTTPParser: false }, handler, async port => {
        eq((await raw(port, loose)).split('\r\n')[0], 'HTTP/1.1 400 Bad Request', 'unless told otherwise');
    });
}

async function main() {
    await basics();
    await chunkedAndTrailers();
    await keepAlive();
    await parsing();
    await upgradeAndContinue();
    await failures();
    await oddments();
    await differences();
}

main().then(() => {
    console.log(fail === 0 ? 'HTTP: all pass' : `HTTP: ${fail} FAILURES`);
    process.exitCode = fail === 0 ? 0 : 1;
}, err => {
    console.log('HTTP: threw ->', err && err.stack ? err.stack : err);
    process.exitCode = 1;
});
