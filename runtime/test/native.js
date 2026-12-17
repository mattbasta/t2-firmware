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
    // Forgetting a callback looks like waiting for ever.
    let stage = '';
    const watchdog = setTimeout(() => {
        console.log(`FAIL still waiting in ${stage}`);
        process.exit(1);
    }, 120000);

    for (const test of [
        replacingTheCallbackThatIsRunning,
        aHandleAfterItClosed,
        detachingABufferInUse,
        parsingInsideAParse,
        methodsInAnyOrder
    ]) {
        stage = test.name;
        await test();
    }

    clearTimeout(watchdog);

    console.log(failures === 0 ? 'NATIVE: all pass' : `NATIVE: ${failures} FAILURES`);
    process.exitCode = failures === 0 ? 0 : 1;
}

// Node has handles too, but not these.
if (typeof net.Socket.prototype._startReading === 'function') {
    main();
} else {
    console.log('NATIVE: skipped (not this runtime)');
}
