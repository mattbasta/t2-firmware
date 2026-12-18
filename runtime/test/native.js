'use strict';

// The native layer, used badly.
//
// Everything in runtime/src is reachable from a program through some object it
// can get hold of — a socket's _handle, a buffer it passed to fs.read — in any
// order it likes. Whatever it does may throw. It may not crash, read or write
// memory that is not there, or forget a callback it accepted. Most of what is
// checked here is checked by running it at all under a sanitized build
// (runtime/scripts/build-sanitized.sh), where a mistake stops the process.

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { Duplex } = require('stream');

let failures = 0;

function eq(actual, expected, label) {
    if (actual !== expected) {
        failures++;
        console.log(`FAIL ${label} -> ${actual} != ${expected}`);
    }
}

function thrown(fn) {
    try {
        fn();
    } catch (err) {
        return err.code || err.name;
    }

    return 'nothing';
}

const turn = ms => new Promise(resolve => setTimeout(resolve, ms || 0));

// A connected pair, with nothing of net.Socket's own going on.
function pair() {
    return new Promise(resolve => {
        const server = net.createServer({ pauseOnConnect: true }, far => {
            server.close();
            near.then(socket => setImmediate(() => {
                // By now net.Socket has started reading, if only to notice the
                // far end going away.
                socket._handle.stopRead();
                resolve({ near: socket, far });
            }));
        });
        const near = new Promise(connected => {
            server.listen(0, '127.0.0.1', () => {
                const socket = net.connect(server.address().port, '127.0.0.1', () => {
                    socket.pause();
                    connected(socket);
                });
            });
        });
    });
}

async function replacingTheCallbackThatIsRunning() {
    const { near, far } = await pair();
    const handle = near._handle;
    const seen = [];

    await new Promise(resolve => {
        (function arm(n) {
            // Distinct values per closure, so that a freed one reads wrong.
            const mine = { n, text: `callback ${n}`.repeat(20) };

            handle.startRead(chunk => {
                handle.stopRead();

                if (n < 5) {
                    arm(n + 1);
                    Array.from({ length: 500 }, (_, i) => ({ i, text: `filler ${i}` }));
                    far.write(String(n + 1));
                }

                seen.push(mine.n, mine.text === `callback ${mine.n}`.repeat(20), String(Buffer.from(chunk)));

                if (n === 5) {
                    resolve();
                }
            });
        })(0);
        far.write('0');
    });

    eq(seen.join(), '0,true,0,1,true,1,2,true,2,3,true,3,4,true,4,5,true,5', 'a read callback that replaces itself');
    near.destroy();
    far.destroy();
}

async function aHandleAfterItClosed() {
    const { near, far } = await pair();
    const handle = near._handle;

    near.destroy();
    far.destroy();
    await turn(20);

    const nop = () => {};

    eq(thrown(() => handle.connect('127.0.0.1', 9, nop)), 'EBADF', 'connect on a closed handle');
    eq(thrown(() => handle.bind('127.0.0.1', 0)), 'EBADF', 'bind on a closed handle');
    eq(thrown(() => handle.listen(5, nop)), 'EBADF', 'listen on a closed handle');
    eq(thrown(() => handle.open(0)), 'EBADF', 'open on a closed handle');
    eq(thrown(() => handle.write([Buffer.from('x')], nop)), 'EPIPE', 'write on a closed handle');
    eq(handle.accept(), null, 'accept on a closed handle');

    let closes = 0;

    handle.close(() => closes++);
    handle.closeReset(() => closes++);
    eq(closes, 2, 'closing a closed handle still calls back');
}

async function detachingABufferInUse() {
    const file = path.join(os.tmpdir(), `t2-native-${process.pid}`);

    fs.writeFileSync(file, Buffer.alloc(1 << 20, 'a'));

    const fd = fs.openSync(file, 'r');
    const view = new Uint8Array(1 << 20);
    const memory = view.buffer;
    const read = new Promise(resolve => fs.read(fd, view, 0, view.length, 0, (err, n) => {
        // Finished with, so this is allowed again from the first moment it could be.
        resolve([err, n, view[n - 1], thrown(() => memory.transfer(0))]);
    }));

    eq(thrown(() => memory.transfer(0)), 'TypeError', 'transfer() during a read');
    eq(thrown(() => memory.transferToFixedLength()), 'TypeError', 'transferToFixedLength() during a read');
    eq(thrown(() => structuredClone(memory, { transfer: [memory] })), 'TypeError', 'structuredClone during a read');
    eq(thrown(() => new MessageChannel().port1.postMessage(memory, [memory])), 'TypeError', 'postMessage during a read');
    eq(view.length, 1 << 20, 'the buffer is still whole');
    eq(String(await read), `,${1 << 20},97,nothing`, 'the read, and a transfer after it');
    eq(view.length, 0, 'the transfer after it worked');

    // A length whose conversion starts the read the check was meant to find.
    const late = new Uint8Array(64);
    let finished;

    eq(thrown(() => late.buffer.transfer({
        valueOf() {
            finished = new Promise(resolve => fs.read(fd, late, 0, 64, 0, resolve));

            return 0;
        }
    })), 'TypeError', 'a read started by transfer()’s own argument');
    await finished;

    // Enough that the kernel cannot take it all at once.
    const { near, far } = await pair();
    const chunk = new Uint8Array(8 << 20).fill(7);
    const list = [chunk];
    const written = new Promise(resolve => near._handle.write(list, resolve));

    list.length = 0; // the list is copied; emptying it lets nothing go
    eq(thrown(() => chunk.buffer.transfer(0)), 'TypeError', 'transfer() during a write');

    let total = 0;

    far.on('data', data => {
        total += data.length;
        eq(data[0] === 7 && data[data.length - 1] === 7, true, 'the bytes are the ones written');
    });
    far.resume();
    eq(await written, null, 'the write finishes');
    eq(thrown(() => chunk.buffer.transfer(0)), 'nothing', 'transfer() after a write');

    while (total < 8 << 20) {
        await turn(5);
    }

    near.destroy();
    far.destroy();
    fs.closeSync(fd);
    fs.unlinkSync(file);

    eq(ArrayBuffer.prototype.transfer.name, 'transfer', 'transfer keeps its name');
    eq(ArrayBuffer.prototype.transfer.length, 0, 'and its length');
    eq(new Uint8Array([1, 2, 3]).buffer.transfer(2).byteLength, 2, 'and its argument');
    eq(structuredClone({ a: [1] }).a[0], 1, 'structuredClone without a transfer list');
}

// Methods at random on a pool of handles, with loop turns in between. The seed
// is printed on failure; pass it in T2_SEED to get the same run again.
// A parser fed again from inside its own callback. llhttp keeps its place in the
// parser, and used to come back in the middle of a word it was no longer
// matching. Whole messages are read; part of one cannot be.
// A view made without a length follows its buffer. The engine tells native code
// the size it began with, so after resize() to something smaller every native
// function that took its word read or wrote past the end. net sent the heap.
async function aBufferThatShrank() {
    const sent = async make => {
        const server = net.createServer().listen(0, '127.0.0.1');

        await new Promise(resolve => server.on('listening', resolve));

        const received = new Promise(resolve => server.on('connection', socket => {
            const chunks = [];

            socket.on('data', chunk => chunks.push(chunk));
            socket.on('end', () => resolve(Buffer.concat(chunks)));
        }));
        const client = net.connect(server.address().port, '127.0.0.1');

        await new Promise(resolve => client.on('connect', resolve));
        client.end(make());

        const bytes = await received;

        server.close();

        return `${bytes.length} ${bytes.toString('latin1').replace(/A/g, '')}`;
    };

    const shrunk = (wrap, to) => () => {
        const memory = new ArrayBuffer(1 << 16, { maxByteLength: 1 << 16 });
        const view = wrap(memory);

        view.fill(65);
        memory.resize(to);

        return view;
    };

    eq(await sent(shrunk(memory => Buffer.from(memory), 8)), '8 ', 'RESIZED: a Buffer that shrank is sent at the size it is');
    eq(await sent(shrunk(memory => new Uint8Array(memory), 8)), '8 ', 'RESIZED: a Uint8Array that shrank likewise');
    eq(await sent(shrunk(memory => Buffer.from(memory), 0)), '0 ', 'RESIZED: down to nothing');
    eq(await sent(shrunk(memory => Buffer.from(memory, 4), 8)), '4 ', 'RESIZED: from an offset');

    const file = path.join(os.tmpdir(), `t2-native-resized-${process.pid}`);
    const view = shrunk(memory => Buffer.from(memory), 8)();

    try {
        fs.writeFileSync(file, view);
        eq(fs.readFileSync(file, 'latin1'), 'AAAAAAAA', 'RESIZED: written to a file at the size it is');
        fs.writeFileSync(file, Buffer.alloc(64, 'b'));

        const fd = fs.openSync(file, 'r');

        eq(fs.readSync(fd, view), 8, 'RESIZED: read into at the size it is');
        eq(thrown(() => fs.readSync(fd, view, 0, 64, 0)), 'ERR_OUT_OF_RANGE', 'RESIZED: and no further');
        fs.closeSync(fd);
        eq(view.toString('latin1'), 'bbbbbbbb', 'RESIZED: with what was read');
    } finally {
        fs.unlinkSync(file);
    }

    const tlsPair = tlsOver(chunk => chunk);
    const got = new Promise(resolve => tlsPair.server.once('data', resolve));

    tlsPair.server.on('error', () => {});
    tlsPair.client.on('error', () => {});
    await new Promise(resolve => tlsPair.client.once('secureConnect', resolve));
    tlsPair.client.write(shrunk(memory => Buffer.from(memory), 8)());
    eq((await got).toString('latin1'), 'AAAAAAAA', 'RESIZED: sent over TLS at the size it is');
    tlsPair.client.destroy();
    tlsPair.server.destroy();
}

function parsingInsideAParse() {
    const { HTTPParser } = require('_http_common');
    const parser = new HTTPParser();
    const bodies = [];
    const inside = [];
    const whole = 'POST /whole HTTP/1.1\r\nContent-Length: 5\r\n\r\ninner';
    const feed = ['GET /half HTTP/1.1\r\nTran', whole];

    parser.initialize(HTTPParser.REQUEST, {});
    parser[HTTPParser.kOnHeadersComplete] = () => {
        while (feed.length > 0) {
            inside.push(parser.execute(Buffer.from(feed.shift())));
        }
    };
    parser[HTTPParser.kOnBody] = chunk => { bodies.push(chunk.toString()); };

    const outer = 'POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nouter\r\n0\r\n\r\n';

    eq(parser.execute(Buffer.from(outer)), outer.length, 'a parse carries on after another inside it');
    eq(inside[0].code, 'HPE_REENTRANT_EXECUTE', 'part of a message inside another is an error');
    eq(inside[1], whole.length, 'a whole one is read');
    eq(bodies.join(), 'inner,outer', 'and neither gets the other\'s body');
    parser.close();
}

// A TLS connection over nothing but memory, with `meddle` in the middle: given
// each chunk and how many came before it, and returning what to pass on.
function tlsOver(meddle, options = {}) {
    const ends = [];
    const passed = [0, 0];

    for (const i of [0, 1]) {
        ends.push(new Duplex({
            read() {},
            write(chunk, encoding, callback) {
                const changed = meddle(Buffer.from(chunk), i, passed[i]++);

                setImmediate(() => {
                    if (changed && !ends[1 - i].destroyed && !ends[1 - i].readableEnded) {
                        ends[1 - i].push(changed);
                    }

                    callback();
                });
            },
            final(callback) {
                ends[1 - i].push(null);
                callback();
            }
        }));
    }

    const server = new tls.TLSSocket(ends[0], { isServer: true, secureContext: tlsContext, ...options });
    const client = tls.connect({ socket: ends[1], servername: 'localhost', ca: pem('root'), ...options });

    return { server, client };
}

const pem = name => fs.readFileSync(path.join(__dirname, 'keys', `${name}.pem`));
const tlsContext = tls.createSecureContext({ cert: pem('server'), key: pem('server-key') });

async function aTlsConnectionUnderAttack() {
    // Not Math.random(), so that a failure is the same one the next time.
    let seed = 1;
    const random = n => {
        seed = Math.imul(seed, 1103515245) + 12345 >>> 0;

        return (seed >>> 8) % n;
    };

    let whole = 0;

    for (let round = 0; round < 240; round++) {
        const victim = round & 1;
        const at = round >> 1 & 3;
        const how = random(5);
        const { server, client } = tlsOver((chunk, end, count) => {
            if (end !== victim || count !== at || round % 40 === 0) {
                return chunk;
            }

            const where = random(chunk.length);

            switch (how) {
            case 0:
                chunk[where] ^= 1 << random(8);

                return chunk;
            case 1:
                return chunk.subarray(0, where);
            case 2:
                return Buffer.concat([chunk, chunk]);
            case 3:
                chunk.fill(random(256), where, where + 8);

                return chunk;
            default: // a length that is not so
                chunk.writeUInt16BE(0xffff, random(chunk.length - 1));

                return chunk;
            }
        }, { minVersion: round & 8 ? 'TLSv1.3' : 'TLSv1.2', maxVersion: round & 8 ? 'TLSv1.3' : 'TLSv1.2' });

        server.on('error', () => {});
        client.on('error', () => {});
        server.on('data', () => {});

        let text = '';

        client.on('data', chunk => { text += chunk; });
        server.end('unharmed');
        client.end('x');

        await Promise.race([
            Promise.all([server, client].map(each => new Promise(resolve => each.once('close', resolve)))),
            turn(round % 40 ? 30 : 5000) // what was cut short may just wait for the rest
        ]);
        server.destroy();
        client.destroy();
        eq(text === '' || text === 'unharmed', true, `TLS, round ${round}: all of it or none (${text})`);
        whole += text === 'unharmed';
    }

    eq(whole >= 6, true, 'TLS: connections that were left alone work');
}

async function aTlsHandleUsedBadly() {
    const { server, client } = tlsOver(chunk => chunk);
    const errors = [];

    server.on('error', err => errors.push(err));
    client.on('error', err => errors.push(err));
    server.write('x');
    await new Promise(resolve => client.once('secureConnect', resolve));
    await new Promise(resolve => client.once('data', resolve));

    const { context } = tlsContext;
    const junk = [undefined, null, -1, 2 ** 40, 'text', {}, [], Buffer.alloc(0), Buffer.alloc(100000, 1), () => {}];

    // In use, so its certificates must not be replaced beneath it.
    for (const bad of junk) {
        for (const method of ['setCert', 'setKey', 'addCACert', 'addCRL', 'setTicketKeys', 'setSessionTimeout']) {
            thrown(() => context[method](bad, bad));
        }
    }

    thrown(() => context.setCert(pem('client')));

    for (const each of [client, server]) {
        const handle = each._handle;

        for (const method of ['exportKeyingMaterial', 'setSession', 'loadSession', 'setMaxSendFragment',
            'setALPNProtocols', 'setServername', 'getPeerCertificate', 'receive']) {
            for (const bad of junk) {
                thrown(() => handle[method](bad, bad, bad));
            }
        }

        each.destroy();

        for (const method of ['getSession', 'getCipher', 'getProtocol', 'getPeerCertificate', 'isSessionReused',
            'verifyError', 'certCbDone', 'clientHelloDone', 'start', 'destroySSL', 'shutdown', 'stopRead']) {
            thrown(() => handle[method](() => {}));
        }
    }

    // A saved session with something wrong in it.
    const good = tlsOver(chunk => chunk);
    let session;

    good.server.on('error', () => {});
    good.client.on('error', () => {});
    good.client.on('session', each => { session = each; });
    good.server.write('x');
    await new Promise(resolve => good.client.once('data', resolve));
    good.client.destroy();
    good.server.destroy();
    eq(Buffer.isBuffer(session), true, 'TLS: there is a session to spoil');

    for (let i = 0; i < session.length; i += 1 + (i >> 4)) {
        const spoilt = Buffer.from(session);

        spoilt[i] ^= 0x41;

        for (const each of [spoilt, session.subarray(0, i)]) {
            let sockets;

            if (thrown(() => { sockets = tlsOver(chunk => chunk, { session: each }); }) === 'nothing') {
                sockets.client.on('error', () => {});
                sockets.server.on('error', () => {});
                await turn();
                sockets.client.destroy();
                sockets.server.destroy();
            }
        }
    }

    await turn(20);
}

// node:crypto's digests are objects of runtime/src/crypto.c, one symbol away from
// any program that has a Hash.
async function aDigestUsedBadly() {
    const crypto = require('crypto');
    const cp = require('child_process');
    const stateOf = object => object[Object.getOwnPropertySymbols(object)
        .find(symbol => symbol.description === 'kHandle')].state;
    const hex = bytes => Buffer.from(bytes).toString('hex');
    const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    const nothing = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const junk = [undefined, null, -1, 2 ** 40, 'text', {}, [], () => {}, new Uint16Array(4), new ArrayBuffer(8),
        new DataView(new ArrayBuffer(8))];

    const state = stateOf(crypto.createHash('sha256'));
    const keyed = stateOf(crypto.createHmac('sha256', 'key'));
    const proto = Object.getPrototypeOf(state);

    eq(typeof state.update, 'function', 'CRYPTO: the digest behind a Hash can be reached');

    for (const bad of junk) {
        eq(thrown(() => state.update(bad)), 'TypeError', `CRYPTO: update(${typeof bad}) on the digest itself`);
        thrown(() => keyed.update(bad));

        for (const method of ['update', 'digest', 'copy']) {
            eq(thrown(() => proto[method].call(bad, Buffer.alloc(1))), 'TypeError', `CRYPTO: ${method}() of something else`);
        }
    }

    eq(thrown(() => proto.update.call(proto, Buffer.alloc(1))), 'TypeError', 'CRYPTO: update() of the prototype');
    eq(thrown(() => keyed.copy()), 'TypeError', 'CRYPTO: an HMAC is not copied');
    state.update(Buffer.from('abc'));
    eq(hex(state.copy().digest()), abc, 'CRYPTO: a copy has what was given, and none of the junk');
    eq(hex(state.digest()), abc, 'CRYPTO: and so has what it was copied from');

    for (const method of ['update', 'digest', 'copy']) {
        eq(thrown(() => state[method](Buffer.alloc(1))), 'TypeError', `CRYPTO: ${method}() after the digest was taken`);
    }

    keyed.digest();
    eq(thrown(() => keyed.digest()), 'TypeError', 'CRYPTO: an HMAC is taken once');
    eq(thrown(() => keyed.update(Buffer.alloc(1))), 'TypeError', 'CRYPTO: and not added to after');

    // Memory that has gone, and memory that has shrunk.
    const gone = new Uint8Array(64).fill(1);

    gone.buffer.transfer();
    eq(crypto.createHash('sha256').update(gone).digest('hex'), nothing, 'CRYPTO: a detached buffer has no bytes to hash');
    eq(crypto.hash('sha256', gone), nothing, 'CRYPTO: in one shot either');
    eq(thrown(() => crypto.createHmac('sha256', gone).update(gone).digest()), 'nothing', 'CRYPTO: nor to key an HMAC');
    eq(crypto.timingSafeEqual(gone, new Uint8Array(0)), true, 'CRYPTO: it equals nothing');
    eq(thrown(() => crypto.randomFillSync(gone)), 'nothing', 'CRYPTO: and there is nothing of it to fill');
    eq(thrown(() => crypto.pbkdf2Sync(gone, gone, 2, 16, 'sha256')), 'nothing', 'CRYPTO: PBKDF2 from a detached buffer');
    eq(thrown(() => crypto.hkdfSync('sha256', gone, gone, gone, 16)), 'nothing', 'CRYPTO: HKDF from one');

    const resizable = new ArrayBuffer(64, { maxByteLength: 128 });
    const tracking = new Uint8Array(resizable);

    tracking.set(Buffer.from('abc'));
    resizable.resize(3);
    eq(crypto.hash('sha256', tracking), abc, 'CRYPTO: a view that shrank is hashed at the size it is');
    resizable.resize(128);
    crypto.randomFillSync(tracking);
    eq(tracking.subarray(64).some(byte => byte !== 0), true, 'CRYPTO: and one that grew is filled to the size it is');
    resizable.resize(0);
    eq(crypto.hash('sha256', tracking), nothing, 'CRYPTO: down to nothing');

    // A fixed view of a buffer that shrank from under it is out of bounds.
    const shrinking = new ArrayBuffer(64, { maxByteLength: 64 });
    const fixed = new Uint8Array(shrinking, 32, 32);

    shrinking.resize(16);
    eq(crypto.hash('sha256', fixed), nothing, 'CRYPTO: a view left outside its buffer has no bytes');
    eq(thrown(() => crypto.randomFillSync(fixed)), 'nothing', 'CRYPTO: and none to fill');

    // What PBKDF2 reads is its own from the moment it is asked.
    const password = new Uint8Array(Buffer.from('password'));
    const salt = new Uint8Array(Buffer.from('salt'));
    const derived = new Promise(resolve => crypto.pbkdf2(password, salt, 20000, 32, 'sha256', (err, key) => resolve(key)));

    password.buffer.transfer();
    salt.fill(0);
    eq(hex(await derived), hex(crypto.pbkdf2Sync('password', 'salt', 20000, 32, 'sha256')),
        'CRYPTO: PBKDF2 is not disturbed by what becomes of its inputs');

    // Digests begun and dropped, for the collector to find.
    for (let round = 0; round < 5000; round++) {
        crypto.createHash('sha512').update('x');
        crypto.createHmac('sha1', 'k').update('x');
        crypto.createHash('sha3-256').copy();
    }

    // Callbacks that throw, from the loop and from the threadpool's return.
    const caught = [];
    const onUncaught = err => caught.push(err.message);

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
    eq(caught.sort().join(), 'from hkdf,from pbkdf2,from randomBytes', 'CRYPTO: a callback that throws is an uncaught exception');

    // Leaving with derivations at work on other threads. Node waits for the ones
    // that have started and so does this, so they are sized for the board.
    const leaving = cp.spawnSync(process.execPath, ['-e', `
        const crypto = require('crypto');

        for (let n = 0; n < 8; n++) {
            crypto.pbkdf2('password', 'salt', 5000, 64, 'sha512', () => console.log('finished'));
        }

        console.log('leaving');
        process.exit(0);
    `], { encoding: 'utf8' });

    eq(`${leaving.status} ${leaving.signal} ${leaving.stdout.trim()}`, '0 null leaving',
        `CRYPTO: exit with PBKDF2 at work${leaving.stderr ? `: ${leaving.stderr.slice(0, 300)}` : ''}`);
}

async function methodsInAnyOrder() {
    const seed = Number(process.env.T2_SEED) || Date.now() % 1e9;
    let state = seed;
    const random = n => {
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;

        return (state >>> 8) % n;
    };

    const server = net.createServer().listen(0, '127.0.0.1');

    await new Promise(resolve => server.on('listening', resolve));

    const port = server.address().port;
    const accepted = [];
    const handles = [];
    let owed = 0;
    let twice = 0;

    server.on('connection', socket => {
        accepted.push(socket);
        socket.on('error', () => {});
    });

    // A callback that has to come exactly once, if the call does not throw.
    function call(handle, method, ...args) {
        let calls = 0;

        owed++;

        try {
            handle[method](...args, () => {
                owed--;
                twice += calls++ ? 1 : 0;

                if (random(4) === 0) {
                    step();
                }
            });
        } catch (err) {
            owed--;
        }
    }

    const fresh = () => {
        const socket = new net.Socket();
        const real = net.connect(random(2) ? port : 1, '127.0.0.1');

        real.on('error', () => {});
        socket.on('error', () => {});

        return real._handle;
    };

    let depth = 0;

    function step() {
        if (++depth > 4) {
            depth--;

            return;
        }

        if (handles.length < 6 || random(12) === 0) {
            const handle = fresh();

            if (handle) {
                handles.push(handle);
            }
        }

        const handle = handles[random(handles.length)];
        const bytes = () => Buffer.alloc(random(5) ? random(300) : 200000, random(256));
        const quiet = fn => {
            try {
                return fn();
            } catch (err) {
                return null;
            }
        };

        switch (random(16)) {
            case 0: call(handle, 'close'); break;
            case 1: call(handle, 'closeReset'); break;
            case 2: case 3: call(handle, 'write', [bytes(), bytes()]); break;
            case 4: call(handle, 'write', []); break;
            case 5: call(handle, 'shutdown'); break;
            case 6: call(handle, 'connect', random(3) ? '127.0.0.1' : 'nonsense', random(2) ? port : 70000); break;
            case 7: quiet(() => handle.bind('127.0.0.1', 0)); break;
            case 8: quiet(() => handle.listen(1, () => quiet(() => handles.push(handle.accept() || handle)))); break;
            case 9: case 10: quiet(() => handle.startRead(() => random(3) || step())); break;
            case 11: quiet(() => handle.stopRead()); break;
            case 12: quiet(() => handle.write({ length: 3, 0: bytes(), 1: 'not bytes', 2: bytes() }, () => {})); break;
            case 13: quiet(() => handle.write({ length: 0xffffffff }, () => {})); break;
            case 14: quiet(() => [handle.fileno(), handle.sockname(true), handle.hasPendingRead(), handle.windowSize()]); break;
            default: quiet(() => [handle.unref(), handle.setNoDelay(true), handle.setKeepAlive(true, 1), handle.ref()]);
        }

        depth--;
    }

    for (let i = 0; i < 1500; i++) {
        step();

        if (random(8) === 0) {
            await turn();
        }
    }

    handles.forEach(handle => call(handle, 'close'));
    accepted.forEach(socket => socket.destroy());
    server.close();

    for (let i = 0; owed > 0 && i < 200; i++) {
        await turn(10);
        accepted.forEach(socket => socket.destroy());
    }

    eq(owed, 0, `every accepted callback came (T2_SEED=${seed})`);
    eq(twice, 0, `and came once (T2_SEED=${seed})`);
}

async function main() {
    for (const test of [
        replacingTheCallbackThatIsRunning,
        aHandleAfterItClosed,
        detachingABufferInUse,
        aBufferThatShrank,
        parsingInsideAParse,
        aTlsConnectionUnderAttack,
        aTlsHandleUsedBadly,
        aDigestUsedBadly,
        methodsInAnyOrder
    ]) {
        // Forgetting a callback looks like waiting for ever. The longest of these
        // takes a minute and a half on a Tessel.
        const watchdog = setTimeout(() => {
            console.log(`FAIL still waiting in ${test.name}`);
            process.exit(1);
        }, 300000);

        await test();
        clearTimeout(watchdog);
    }

    console.log(failures === 0 ? 'NATIVE: all pass' : `NATIVE: ${failures} FAILURES`);
    process.exitCode = failures === 0 ? 0 : 1;
}

// Node has handles too, but not these.
if (typeof net.Socket.prototype._startReading === 'function') {
    main();
} else {
    console.log('NATIVE: skipped (not this runtime)');
}
