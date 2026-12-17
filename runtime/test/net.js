// node:net — sockets as streams.
//
// Differential, like the fs suite: every assertion here must hold on stock Node
// as well as on this runtime.
//
//   runtime/test/run.sh <node>      # this runtime
//   node runtime/test/net.js        # the reference

'use strict';

const net = require('net');
const fs = require('fs');
const path = require('path');

let fail = 0;
const eq = (actual, expected, label) => {
    if (String(actual) !== String(expected)) {
        fail++;
        console.log('FAIL', label, '->', actual, '!=', expected);
    }
};

// --- address classification --------------------------------------------------

eq(net.isIP('127.0.0.1'), 4, 'isIP v4');
eq(net.isIP('::1'), 6, 'isIP v6');
eq(net.isIP('not an ip'), 0, 'isIP rejects');
eq(net.isIP('256.1.1.1'), 0, 'isIP rejects an out-of-range octet');
eq(net.isIPv4('10.0.0.1'), true, 'isIPv4');
eq(net.isIPv4('::1'), false, 'isIPv4 on a v6 address');
eq(net.isIPv6('fe80::1'), true, 'isIPv6');
eq(typeof net.Socket, 'function', 'net.Socket');
eq(typeof net.Server, 'function', 'net.Server');
eq(net.connect === net.createConnection, true, 'net.connect aliases createConnection');

// --- arguments are checked, not coerced --------------------------------------
// A bad port used to be truncated to sixteen bits and connected to.

const throwsCode = (fn, code, label) => {
    try {
        fn();
        fail++;
        console.log('FAIL', label, '-> did not throw');
    } catch (err) {
        eq(err.code, code, label);
    }
};

throwsCode(() => net.connect({ port: 99999 }), 'ERR_SOCKET_BAD_PORT', 'connect rejects a port above 65535');
throwsCode(() => net.connect({ port: 'abc' }), 'ERR_SOCKET_BAD_PORT', 'connect rejects a non-numeric port');
throwsCode(() => net.connect({ port: -1 }), 'ERR_SOCKET_BAD_PORT', 'connect rejects a negative port');
throwsCode(() => net.connect({ port: 1.5 }), 'ERR_SOCKET_BAD_PORT', 'connect rejects a fractional port');
throwsCode(() => net.connect({}), 'ERR_MISSING_ARGS', 'connect needs a port or a path');
throwsCode(() => net.createServer().listen({ port: -1 }), 'ERR_SOCKET_BAD_PORT', 'listen rejects a bad port');
throwsCode(() => new net.Socket().setTimeout('soon'), 'ERR_INVALID_ARG_TYPE', 'setTimeout rejects a string');
throwsCode(() => new net.Socket().setTimeout(-1), 'ERR_OUT_OF_RANGE', 'setTimeout rejects a negative duration');
throwsCode(() => new net.Socket().setTimeout(10, 'cb'), 'ERR_INVALID_ARG_TYPE', 'setTimeout rejects a non-function callback');

const dir = fs.mkdtempSync('/tmp/t2net-');

function once(emitter, event) {
    return new Promise(resolve => emitter.once(event, resolve));
}

async function unixSocketRoundTrip() {
    const sockPath = path.join(dir, 'echo.sock');
    const received = [];

    const server = net.createServer(conn => {
        conn.on('data', chunk => {
            received.push(chunk.toString());
            conn.write(chunk.toString().toUpperCase());
        });
        conn.on('end', () => conn.end());
    });

    server.listen(sockPath);
    await once(server, 'listening');

    eq(fs.existsSync(sockPath), true, 'listening created the socket file');

    const client = net.createConnection({ path: sockPath });

    await once(client, 'connect');

    const replies = [];

    client.on('data', chunk => replies.push(chunk.toString()));

    client.write('hello');
    await new Promise(resolve => setTimeout(resolve, 50));

    eq(received.join(''), 'hello', 'server received the client write');
    eq(replies.join(''), 'HELLO', 'client received the reply');
    eq(client.bytesWritten, 5, 'bytesWritten');
    eq(client.bytesRead, 5, 'bytesRead');

    // cork/uncork is the path tessel-export.js uses around every SPI batch:
    // three writes, one flush, bytes in order.
    client.cork();
    client.write('a');
    client.write('b');
    client.write('c');
    client.uncork();

    await new Promise(resolve => setTimeout(resolve, 50));
    eq(received.join(''), 'helloabc', 'corked writes arrive in order');

    const ended = once(client, 'close');

    client.end();
    await ended;

    eq(client.destroyed, true, 'client is destroyed after close');

    const closed = once(server, 'close');

    server.close();
    await closed;
}

async function tcpRoundTrip() {
    const server = net.createServer(conn => {
        conn.pipe(conn); // echo
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const address = server.address();

    eq(typeof address.port, 'number', 'server.address() reports a port');
    eq(address.port > 0, true, 'the port was assigned');
    eq(address.address, '127.0.0.1', 'server.address() reports the host');

    const client = net.createConnection({ port: address.port, host: '127.0.0.1' });

    await once(client, 'connect');

    eq(client.remotePort, address.port, 'remotePort');
    eq(client.remoteAddress, '127.0.0.1', 'remoteAddress');
    eq(typeof client.localPort, 'number', 'localPort');
    eq(client.readyState, 'open', 'readyState while open');

    // chained setters return the socket
    eq(client.setNoDelay(true), client, 'setNoDelay returns the socket');
    eq(client.setKeepAlive(true, 1000), client, 'setKeepAlive returns the socket');
    eq(client.ref(), client, 'ref returns the socket');
    eq(client.unref(), client, 'unref returns the socket');
    client.ref();

    const echoed = [];

    client.on('data', chunk => echoed.push(chunk.toString()));
    client.write('over tcp');

    await new Promise(resolve => setTimeout(resolve, 50));
    eq(echoed.join(''), 'over tcp', 'tcp echo round trip');

    const closed = once(client, 'close');

    client.end();
    await closed;

    const serverClosed = once(server, 'close');

    server.close();
    await serverClosed;
}

async function hostnameResolution() {
    const server = net.createServer(conn => conn.end('resolved'));

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    // 'localhost' has to go through a name lookup before connecting.
    const client = net.createConnection({ port: server.address().port, host: 'localhost' });
    const chunks = [];

    client.on('data', chunk => chunks.push(chunk.toString()));
    await once(client, 'connect');
    await once(client, 'end');

    eq(chunks.join(''), 'resolved', 'connecting by hostname resolves and works');

    client.destroy();

    const serverClosed = once(server, 'close');

    server.close();
    await serverClosed;
}

// A name with several addresses, not all of which work. What is usual is an IPv6
// address on a network that has no IPv6.
async function severalAddresses() {
    const server = net.createServer(conn => conn.on('error', () => {}).resume().end('found'));

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const { port } = server.address();
    const lookup = (...addresses) => (host, options, callback) => {
        eq(options.all, true, 'the lookup is asked for all the addresses');
        setImmediate(callback, null, addresses.map(address => ({ address, family: net.isIP(address) })));
    };

    // Nothing listens on these, and 2001:db8:: is nowhere: refused, unreachable
    // or silent, depending on the network.
    for (const broken of [['127.0.0.2'], ['::1'], ['2001:db8::1'], ['2001:db8::1', '2001:db8::2', '::1']]) {
        const client = net.connect({
            port, host: 'several', lookup: lookup(...broken, '127.0.0.1'), autoSelectFamilyAttemptTimeout: 100
        });
        const looked = [];
        let text = '';

        client.on('lookup', (err, address) => looked.push(address));
        client.setEncoding('utf8');
        client.on('data', chunk => { text += chunk; });
        client.write('written before connecting');
        await once(client, 'close');

        eq(text, 'found', `reaches the address that works, after ${broken}`);
        eq(looked.length, broken.length + 1, "and 'lookup' is emitted for each");
        eq(client.remoteAddress === undefined || client.remoteAddress === '127.0.0.1', true, 'and that is where it is');
    }

    const order = net.connect({
        port, host: 'several', lookup: lookup('::1', '2001:db8::1', '::1', '127.0.0.2', '127.0.0.1'), autoSelectFamilyAttemptTimeout: 100
    });

    await once(order, 'connect');
    eq(order.autoSelectFamilyAttemptedAddresses.join(),
       [`::1:${port}`, `127.0.0.2:${port}`, `2001:db8::1:${port}`, `127.0.0.1:${port}`].join(), 'families take turns, and none is tried twice');
    order.destroy();
    server.close();
    await once(server, 'close');

    const none = net.connect({ port, host: 'several', lookup: lookup('::1', '127.0.0.1') });
    const err = await once(none, 'error');

    eq(err.constructor.name, 'AggregateError', 'when none works the error has all of them');
    eq(err.errors.length, 2, 'one for each address');
    eq(err.code, err.errors[0].code, 'and the code of the first');
    eq(err.errors[1].message, `connect ECONNREFUSED 127.0.0.1:${port}`, 'which are ordinary errors');

    // Destroyed half way through: nothing may go on trying.
    const given = net.connect({ port, host: 'several', lookup: lookup('::1', '127.0.0.1') });

    given.on('error', () => eq(true, false, 'a destroyed socket has nothing to report'));
    given.once('connectionAttempt', () => process.nextTick(() => given.destroy()));
    await once(given, 'close');
    eq(given.autoSelectFamilyAttemptedAddresses.length, 1, 'destroying it stops the attempts');
}

// What the system refuses at once is an error event like any other. It used to
// be thrown, from inside the lookup, where nothing could catch it.
async function refusedAtOnce() {
    for (const options of [
        { host: '255.255.255.255' },
        { host: 'a-name', lookup: (host, opts, callback) => setImmediate(callback, null, [{ address: '255.255.255.255', family: 4 }]) }
    ]) {
        const client = net.connect({ port: 80, ...options });
        const err = await once(client, 'error');

        eq(err.syscall, 'connect', `an address that cannot be connected to is an error event (${err.code})`);
        eq(err.address, '255.255.255.255', 'that says which');
        eq(client.destroyed, true, 'and destroys the socket');
    }
}

async function errorPaths() {
    const missing = net.createConnection({ path: path.join(dir, 'not-there.sock') });
    const err = await once(missing, 'error');

    eq(['ENOENT', 'ECONNREFUSED'].includes(err.code), true, `connecting to a missing socket fails (${err.code})`);
    eq(missing.destroyed, true, 'a failed connect destroys the socket');

    // Writing after destroy reports through the callback rather than throwing.
    const gone = new net.Socket();

    gone.destroy();

    const writeErr = await new Promise(resolve => gone.write('x', resolve));

    eq(writeErr instanceof Error, true, 'writing to a destroyed socket reports an error');
}

async function endpointErrors() {
    // Node's net errors name the endpoint, in the message and as properties.
    const refused = await once(net.connect(1, '127.0.0.1'), 'error');

    eq(refused.code, 'ECONNREFUSED', 'connecting to a closed port is refused');
    eq(refused.syscall, 'connect', 'the error names the syscall');
    eq(refused.address, '127.0.0.1', 'the error carries the address');
    eq(refused.port, 1, 'the error carries the port');
    eq(refused.message, 'connect ECONNREFUSED 127.0.0.1:1', 'and the message reads as Node\'s does');

    const first = net.createServer();

    first.listen(0, '127.0.0.1');
    await once(first, 'listening');

    const second = net.createServer();

    second.listen(first.address().port, '127.0.0.1');

    const inUse = await once(second, 'error');

    eq(inUse.code, 'EADDRINUSE', 'listening on a taken port reports EADDRINUSE');
    eq(inUse.syscall, 'listen', 'as a listen error');
    eq(inUse.port, first.address().port, 'carrying the port');
    eq(inUse.message.startsWith('listen EADDRINUSE: address already in use 127.0.0.1:'), true,
        `with Node's message (${inUse.message})`);

    const closed = once(first, 'close');

    first.close();
    await closed;

    // With no host, a server is reachable over either address family.
    const any = net.createServer(conn => conn.end('any'));

    any.listen(0);
    await once(any, 'listening');

    for (const host of ['127.0.0.1', 'localhost']) {
        const chunks = [];
        const client = net.connect(any.address().port, host);

        client.on('data', chunk => chunks.push(chunk.toString()));
        await once(client, 'close');
        eq(chunks.join(''), 'any', `a host-less server answers on ${host}`);
    }

    const anyClosed = once(any, 'close');

    any.close();
    await anyClosed;
}

// Each of these once hung, and was found by Node's own test suite timing out.
async function lifecycle() {
    const { Writable, Duplex } = require('stream');
    const server = net.createServer(conn => {
        conn.resume();
        conn.on('end', () => conn.end());
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const port = server.address().port;

    // end() before the connection exists still has to send a FIN once it does.
    const early = net.connect(port, '127.0.0.1');

    early.end();
    await once(early, 'close');
    eq(early.destroyed, true, 'end() before connect still closes the socket');

    // A net.Socket outlives its connection: reconnecting from 'close' works.
    const again = new net.Socket();
    let cycles = 0;

    await new Promise(resolve => {
        again.on('connect', () => again.end('x'));
        again.on('close', () => {
            if (++cycles === 2) {
                resolve();
            } else {
                again.connect(port, '127.0.0.1');
            }
        });
        again.resume();
        again.connect(port, '127.0.0.1');
    });
    eq(cycles, 2, 'a closed socket can be connected again');
    eq(again.bytesWritten, 1, 'and its counters restart with the connection');

    // options.lookup replaces the resolver, and 'lookup' reports what it said.
    let lookups = 0;
    const custom = net.connect({
        host: 'not-a-real-host.invalid',
        port,
        // Modern Node resolves through a different path when it races address
        // families; this pins the classic one, where 'lookup' is emitted.
        autoSelectFamily: false,
        lookup(host, options, callback) {
            lookups++;

            // Asynchronously, as a real resolver answers — and so the 'lookup'
            // listener below is attached before the answer arrives.
            process.nextTick(() => {
                if (options.all) {
                    callback(null, [{ address: '127.0.0.1', family: 4 }]);
                } else {
                    callback(null, '127.0.0.1', 4);
                }
            });
        }
    });
    const seen = [];

    custom.on('lookup', (err, address, family, host) => seen.push(`${address}/${family}/${host}`));
    await once(custom, 'connect');
    eq(lookups, 1, 'a custom lookup is called instead of the resolver');
    eq(seen.join(), '127.0.0.1/4/not-a-real-host.invalid', "'lookup' reports the answer");
    custom.destroy();

    // A socket is not idle once it is destroyed, so it cannot time out.
    const dead = net.connect(port, '127.0.0.1');

    await once(dead, 'connect');
    dead.destroy();

    let timedOut = false;

    eq(dead.setTimeout(1, () => { timedOut = true; }), dead, 'setTimeout on a destroyed socket returns it');
    await new Promise(resolve => setTimeout(resolve, 30));
    eq(timedOut, false, 'and never fires');

    // 'end' listeners still see a writable socket: the auto-end comes a tick
    // later, so a caller can send a last word from its own 'end' handler.
    const ender = net.createServer(conn => conn.end());

    ender.listen(0, '127.0.0.1');
    await once(ender, 'listening');

    const polite = net.connect(ender.address().port, '127.0.0.1');
    let writableAtEnd;

    polite.on('end', () => { writableAtEnd = polite.writable; });
    polite.resume();
    await once(polite, 'close');
    eq(writableAtEnd, true, "the socket is still writable inside its own 'end' listener");

    const enderClosed = once(ender, 'close');

    ender.close();
    await enderClosed;

    const closed = once(server, 'close');

    server.close();
    await closed;

    // maxConnections: the extra connection is accepted and dropped, and the
    // server hears about it through 'drop'.
    const limited = net.createServer(conn => conn.resume());

    limited.maxConnections = 1;
    limited.listen(0, '127.0.0.1');
    await once(limited, 'listening');

    const first = net.connect(limited.address().port, '127.0.0.1');

    await once(first, 'connect');

    const dropped = once(limited, 'drop');
    const second = net.connect(limited.address().port, '127.0.0.1');

    second.on('error', () => {});
    second.resume();

    const info = await dropped;

    eq(info.remoteAddress, '127.0.0.1', "'drop' describes the refused connection");
    await once(second, 'close');
    first.destroy();

    const limitedClosed = once(limited, 'close');

    limited.close();
    await limitedClosed;

    // Two stream behaviours every socket rests on. A failed write on an
    // autoDestroy stream raises 'error' — it used to raise only 'close', so an
    // EPIPE on a socket was silent.
    const events = [];

    await new Promise(resolve => {
        const w = new Writable({ autoDestroy: true, write(chunk, enc, cb) { cb(new Error('boom')); } });

        w.on('error', err => events.push(`error:${err.message}`));
        w.on('close', () => {
            events.push('close');
            resolve();
        });
        w.write('x');
    });
    eq(events.join(), 'error:boom,close', "a failed write emits 'error' and then 'close'");

    // And iterating a half-open Duplex finishes when the readable side does.
    const half = new Duplex({ allowHalfOpen: true, read() {}, write(chunk, enc, cb) { cb(); } });
    let iterated = '';

    half.push('abc');
    half.push(null);

    for await (const chunk of half) {
        iterated += chunk;
    }

    eq(iterated, 'abc', 'for await over a half-open Duplex completes');
}

async function halfOpen() {
    const sockPath = path.join(dir, 'half.sock');
    const server = net.createServer({ allowHalfOpen: true }, conn => {
        conn.on('end', () => {
            // The readable side ended, but with allowHalfOpen the writable side
            // is still ours to use.
            conn.end('after end');
        });
        conn.resume();
    });

    server.listen(sockPath);
    await once(server, 'listening');

    const client = net.createConnection({ path: sockPath });

    await once(client, 'connect');

    const chunks = [];

    client.on('data', chunk => chunks.push(chunk.toString()));
    client.end();
    await once(client, 'end');

    eq(chunks.join(''), 'after end', 'allowHalfOpen lets the peer reply after end');

    client.destroy();

    const serverClosed = once(server, 'close');

    server.close();
    await serverClosed;
}

async function eventOrdering() {
    const sockPath = path.join(dir, 'order.sock');
    const server = net.createServer(conn => conn.end());

    server.listen(sockPath);
    await once(server, 'listening');

    const client = net.createConnection({ path: sockPath });
    const order = [];

    client.on('connect', () => order.push('connect'));
    client.on('end', () => order.push('end'));
    client.on('close', () => order.push('close'));
    client.resume();

    await once(client, 'close');
    eq(order.join(','), 'connect,end,close', 'connect then end then close');

    const serverClosed = once(server, 'close');

    server.close();
    await serverClosed;
}

async function largeTransfer() {
    const sockPath = path.join(dir, 'big.sock');
    const payload = 'x'.repeat(512 * 1024);
    const server = net.createServer(conn => {
        conn.end(payload);
    });

    server.listen(sockPath);
    await once(server, 'listening');

    const client = net.createConnection({ path: sockPath });
    let total = 0;

    client.on('data', chunk => {
        total += chunk.length;
    });

    await once(client, 'end');
    eq(total, payload.length, 'a payload larger than one buffer arrives whole');

    client.destroy();

    const serverClosed = once(server, 'close');

    server.close();
    await serverClosed;
}

// net.Socket and net.Server predate classes, and are inherited from that way —
// http.Server among them.
async function constructors() {
    const util = require('util');

    function Legacy(options) {
        net.Socket.call(this, options);
        this.mine = true;
    }

    util.inherits(Legacy, net.Socket);

    const legacy = new Legacy();

    eq(legacy instanceof net.Socket && legacy.mine, true, 'net.Socket.call(this) with util.inherits');
    eq(typeof legacy._writableState, 'object', 'the ES5 subclass is an initialised stream');
    eq(net.Socket() instanceof net.Socket, true, 'net.Socket() without new');
    eq(new (class extends net.Socket {})() instanceof net.Socket, true, 'class extends net.Socket');

    function LegacyServer() {
        net.Server.call(this, conn => conn.end('legacy'));
    }

    util.inherits(LegacyServer, net.Server);

    const server = new LegacyServer();

    server.listen('0');
    await once(server, 'listening');
    eq(server.address().port > 0, true, 'a numeric string is a port, not a path');

    const client = net.connect(String(server.address().port), '127.0.0.1');
    const chunks = [];

    client.on('data', chunk => chunks.push(chunk));

    const hadError = await once(client, 'close');

    eq(Buffer.concat(chunks).toString(), 'legacy', 'an ES5-inherited server accepts');
    eq(hadError, false, "'close' says whether there was an error");
    eq(client.writable, false, 'a destroyed socket is not writable');
    server.close();
    await once(server, 'close');
}

async function destroySoonAfterFinish() {
    const server = net.createServer({ allowHalfOpen: true }, conn => {
        conn.end('bye', () => {
            conn.destroySoon();
            setImmediate(() => {
                eq(conn.destroyed, true, 'destroySoon() after the last write has gone still destroys');
                server.close();
            });
        });
    });

    server.listen(0);
    await once(server, 'listening');

    const client = net.connect({ port: server.address().port, host: '127.0.0.1', noDelay: true });

    client.setKeepAlive(true, 1000);
    client.resume();
    await once(server, 'close');
}

async function timeouts() {
    const socket = new net.Socket();
    let fired = 0;
    const listener = () => fired++;

    socket.setTimeout(20, listener);
    eq(socket.timeout, 20, 'socket.timeout');
    socket.setTimeout(0, listener);
    eq(socket.listenerCount('timeout'), 0, 'setTimeout(0, fn) removes the listener');
    await new Promise(resolve => setTimeout(resolve, 40));
    eq(fired, 0, 'and disarms the timer');
    socket.destroy();
}

async function main() {
    await constructors();
    await destroySoonAfterFinish();
    await timeouts();
    await unixSocketRoundTrip();
    await tcpRoundTrip();
    await hostnameResolution();
    await severalAddresses();
    await refusedAtOnce();
    await errorPaths();
    await endpointErrors();
    await lifecycle();
    await halfOpen();
    await eventOrdering();
    await largeTransfer();
}

main().then(() => {
    // unref() before listen() has to be remembered, not dropped: if it were,
    // this server would hold the process open and the suite would never exit.
    net.createServer().unref().listen(0);

    fs.rmSync(dir, { recursive: true, force: true });
    console.log(fail === 0 ? 'NET: all pass' : `NET: ${fail} FAILURES`);
    process.exitCode = fail === 0 ? 0 : 1;
}, err => {
    console.log('NET: threw ->', err && err.stack ? err.stack : err);
    process.exitCode = 1;
});
