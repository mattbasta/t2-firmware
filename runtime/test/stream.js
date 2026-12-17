// stream conformance.

const stream = require('stream');
const { Readable, Writable, Duplex, Transform, PassThrough, pipeline, finished } = stream;

let fail = 0;
const eq = (actual, expected, label) => {
    if (String(actual) !== String(expected)) {
        fail++;
        console.log('FAIL', label, '->', actual, '!=', expected);
    }
};

function collect(readable) {
    return new Promise((resolve, reject) => {
        const chunks = [];

        readable.on('data', chunk => chunks.push(chunk));
        readable.on('end', () => resolve(chunks));
        readable.on('error', reject);
    });
}

function sink(target) {
    return new Writable({
        write(chunk, encoding, cb) {
            target.push(chunk.toString());
            cb();
        }
    });
}

async function main() {
    // --- shape ---------------------------------------------------------------
    eq(stream === stream.Stream, true, 'module export is the Stream constructor');
    eq(typeof stream.Stream.prototype.pipe, 'function', 'legacy Stream has pipe');
    eq(new Readable({ read() {} }) instanceof stream.Stream, true, 'Readable instanceof Stream');
    eq(new Writable({ write() {} }) instanceof stream.Stream, true, 'Writable instanceof Stream');
    eq(new Duplex({ read() {}, write() {} }) instanceof Readable, true, 'Duplex instanceof Readable');
    eq(new Transform() instanceof Duplex, true, 'Transform instanceof Duplex');
    eq(new PassThrough() instanceof Transform, true, 'PassThrough instanceof Transform');

    // --- readable ------------------------------------------------------------
    const readable = new Readable({
        read() {
            this.push('one');
            this.push('two');
            this.push(null);
        }
    });

    eq((await collect(readable)).join('|'), 'one|two', 'Readable push/data/end');

    const encoded = new Readable({ encoding: 'utf8', read() { this.push(Buffer.from('héllo')); this.push(null); } });
    eq((await collect(encoded))[0], 'héllo', 'Readable with encoding decodes');

    const objects = new Readable({ objectMode: true, read() { this.push({ n: 1 }); this.push(null); } });
    eq((await collect(objects))[0].n, 1, 'objectMode preserves objects');

    // --- writable ------------------------------------------------------------
    const written = [];
    const writable = sink(written);

    await new Promise(resolve => {
        writable.on('finish', resolve);
        writable.write('a');
        writable.write('b');
        writable.end();
    });

    eq(written.join(''), 'ab', 'Writable write/end/finish');

    // --- pipe ----------------------------------------------------------------
    const piped = [];

    await new Promise(resolve => {
        const src = new Readable({ read() { this.push('x'); this.push('y'); this.push(null); } });

        src.pipe(sink(piped)).on('finish', resolve);
    });

    eq(piped.join(''), 'xy', 'pipe');

    // --- transform -----------------------------------------------------------
    const upper = new Transform({
        transform(chunk, encoding, cb) {
            cb(null, chunk.toString().toUpperCase());
        }
    });

    const transformed = [];

    await new Promise(resolve => {
        const src = new Readable({ read() { this.push('ab'); this.push(null); } });

        src.pipe(upper).pipe(sink(transformed)).on('finish', resolve);
    });

    eq(transformed.join(''), 'AB', 'Transform');

    // --- duplex, the shape tessel-export.js uses for UART ---------------------
    const sent = [];

    class Port extends Duplex {
        _write(chunk, encoding, cb) {
            sent.push(chunk.toString());
            cb();
        }

        _read() {
            this.push('rx');
            this.push(null);
        }
    }

    const port = new Port();

    port.write('tx');
    eq(sent.join(''), 'tx', 'Duplex writable half');
    eq((await collect(port)).join(''), 'rx', 'Duplex readable half');

    // --- Readable.from -------------------------------------------------------
    eq(typeof Readable.from, 'function', 'Readable.from exists');
    eq((await collect(Readable.from(['p', 'q']))).join(''), 'pq', 'Readable.from(iterable)');

    async function* generate() {
        yield 'g1';
        yield 'g2';
    }

    eq((await collect(Readable.from(generate()))).join('|'), 'g1|g2', 'Readable.from(async iterable)');

    // --- async iteration -----------------------------------------------------
    const iterated = [];

    for await (const chunk of Readable.from(['i1', 'i2'])) {
        iterated.push(chunk);
    }

    eq(iterated.join('|'), 'i1|i2', 'for await over a Readable');

    // --- pipeline and finished ----------------------------------------------
    const pipelined = [];

    await new Promise((resolve, reject) => {
        pipeline(
            Readable.from(['1', '2']),
            new PassThrough(),
            sink(pipelined),
            err => (err ? reject(err) : resolve())
        );
    });

    eq(pipelined.join(''), '12', 'pipeline');

    const promised = [];

    await stream.promises.pipeline(Readable.from(['3']), sink(promised));
    eq(promised.join(''), '3', 'stream.promises.pipeline');

    await stream.promises.finished(Readable.from(['4']).resume());
    eq(true, true, 'stream.promises.finished resolves');

    // --- errors --------------------------------------------------------------
    let caught = null;

    try {
        await new Promise((resolve, reject) => {
            pipeline(
                new Readable({ read() { this.destroy(new Error('source failed')); } }),
                new PassThrough(),
                sink([]),
                err => (err ? reject(err) : resolve())
            );
        });
    } catch (err) {
        caught = err;
    }

    eq(caught && caught.message, 'source failed', 'pipeline propagates a source error');

    const destroyed = new Readable({ read() {} });
    let destroyError = null;

    destroyed.on('error', err => { destroyError = err; });
    destroyed.destroy(new Error('boom'));
    await new Promise(resolve => setTimeout(resolve, 0));
    eq(destroyError && destroyError.message, 'boom', 'destroy(err) emits error');

    // The state getters, the iterator helpers and the ES5 spelling.
    eq(destroyed.destroyed && destroyed.closed, true, 'destroyed and closed');
    eq(destroyed.errored && destroyed.errored.message, 'boom', 'errored');

    const ended = sink([]);

    ended.end('x');
    eq(ended.writableEnded, true, 'writableEnded');
    await stream.promises.finished(ended);
    eq(ended.writableFinished, true, 'writableFinished');
    eq(await Readable.from([1, 2, 3]).map(n => n * 2).toArray(), '2,4,6', 'Readable.map().toArray()');

    function Upper() {
        Transform.call(this);
    }

    require('util').inherits(Upper, Transform);
    Upper.prototype._transform = (chunk, encoding, callback) => callback(null, String(chunk).toUpperCase());

    const shouting = new Upper();

    shouting.end('legacy');
    eq(String((await shouting.toArray())[0]), 'LEGACY', 'Transform.call(this) with util.inherits');

    // A write to a pipe nobody reads fails, and has to say so.
    const broken = require('child_process').spawnSync('sh', ['-c', `"${process.execPath}" -e "${[
        "process.stdout.on('error', e => { process.stderr.write(e.code); process.exit(0) });",
        "(function w() { process.stdout.write('x'.repeat(4096)); setImmediate(w) })()"
    ].join('')}" | true`], { timeout: 60000 });

    eq(broken.stderr.toString(), 'EPIPE', "a failed stdout write is an 'error' event");

    // The same through console.log alone, which does not build the stream until
    // it has to. Once ran for ever.
    for (const touch of ['', 'process.stdout;']) {
        const looped = require('child_process').spawnSync('sh', ['-c', `"${process.execPath}" -e "${[
            touch,
            "process.on('exit', code => process.stderr.write('code=' + code));",
            "setTimeout(() => process.exit(9), 5000);",
            "setInterval(() => console.log('x'), 1);"
        ].join('')}" | true`]);

        eq(/code=\d+/.exec(looped.stderr.toString())[0], 'code=1',
            `console.log to a closed pipe ends the program${touch && ' (stream in use)'}`);
    }

    console.log(fail === 0 ? 'STREAM: all pass' : `STREAM: ${fail} FAILURES`);
    process.exitCode = fail === 0 ? 0 : 1;
}

main().catch(err => {
    console.log('STREAM: threw', err && err.stack);
    process.exitCode = 1;
});
