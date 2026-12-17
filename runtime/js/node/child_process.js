// node:child_process.
//
// spawn() is uv_spawn on the runtime's loop with its stdio wired to pipe handles
// that net.Socket wraps, so a child's stdout is an ordinary socket and gets
// everything a socket has. exec and execFile are buffering wrappers over it.
//
// The synchronous family is the part with no substrate in txiki at all, and the
// part the Tessel needs most: tessel-export.js resets the SAMD21 coprocessor
// with five execSync calls in a row. It runs the child on a private libuv loop
// (runtime/src/process.c), the way Node does.
//
// fork() is an omission, not an oversight — see runtime/docs/omissions.md.

'use strict';

const EventEmitter = require('events');
const net = require('net');

const binding = __native.process;
const netBinding = __native.net;
const constants = __native.constants;

const kPromisify = Symbol.for('nodejs.util.promisify.custom');

// --- errors ---------------------------------------------------------------------

function typeError(code, message) {
    const err = new TypeError(message);

    err.code = code;

    return err;
}

function invalidArg(name, expected, actual) {
    const received = actual === null || actual === undefined
        ? ` Received ${actual}`
        : typeof actual === 'function'
            ? ` Received function ${actual.name}`
            : typeof actual === 'object'
                ? ` Received an instance of ${actual.constructor?.name ?? 'Object'}`
                : ` Received type ${typeof actual} (${typeof actual === 'string' ? `'${actual}'` : String(actual)})`;

    return typeError('ERR_INVALID_ARG_TYPE', `The "${name}" argument must be of type ${expected}.${received}`);
}

// Node's shape for a failed spawn: "spawn <file> ENOENT", with the file and its
// arguments attached. Era code matches on err.code; people read the rest.
function spawnError(code, errno, syscall, file, args) {
    const err = new Error(`${syscall} ${file} ${code}`);

    err.errno = errno;
    err.code = code;
    err.syscall = `${syscall} ${file}`;
    err.path = file;
    err.spawnargs = args;

    return err;
}

// --- signals ----------------------------------------------------------------------

const signalNames = new Map();

for (const [name, value] of Object.entries(constants)) {
    if (name.startsWith('SIG') && !signalNames.has(value)) {
        signalNames.set(value, name);
    }
}

function toSignal(signal, fallback) {
    if (signal === undefined || signal === null) {
        signal = fallback;
    }

    if (signal === 0) {
        return 0;
    }

    if (typeof signal === 'number' && signalNames.has(signal)) {
        return signal;
    }

    if (typeof signal === 'string' && signal.startsWith('SIG') && typeof constants[signal] === 'number') {
        return constants[signal];
    }

    throw typeError('ERR_UNKNOWN_SIGNAL', `Unknown signal: ${signal}`);
}

// --- argument normalization ---------------------------------------------------------

function environmentPairs(env) {
    const source = env ?? process.env;
    const pairs = [];

    for (const key of Object.keys(source)) {
        const value = source[key];

        if (value !== undefined) {
            pairs.push(`${key}=${value}`);
        }
    }

    return pairs;
}

function normalizeSpawn(file, args, options) {
    if (typeof file !== 'string') {
        throw invalidArg('file', 'string', file);
    }

    if (file.length === 0) {
        throw typeError('ERR_INVALID_ARG_VALUE', "The argument 'file' cannot be empty. Received ''");
    }

    if (Array.isArray(args)) {
        // Coerced once, here: an argument's toString() may have side effects,
        // and Node calls it exactly one time.
        args = args.map(String);
    } else if (args === undefined || args === null) {
        args = [];
    } else if (typeof args === 'object') {
        options = args;
        args = [];
    } else {
        throw invalidArg('args', 'object', args);
    }

    if (options === undefined) {
        options = {};
    } else if (options === null || typeof options !== 'object') {
        throw invalidArg('options', 'object', options);
    }

    if (options.timeout !== undefined && options.timeout !== null) {
        if (typeof options.timeout !== 'number') {
            throw invalidArg('timeout', 'number', options.timeout);
        }

        if (!Number.isInteger(options.timeout) || options.timeout < 0) {
            const err = new RangeError(`The value of "timeout" is out of range. It must be >= 0 && <= 4294967295. Received ${options.timeout}`);

            err.code = 'ERR_OUT_OF_RANGE';

            throw err;
        }
    }

    if (options.killSignal !== undefined && options.killSignal !== null) {
        toSignal(options.killSignal, 'SIGTERM');
    }

    if (options.cwd !== undefined && options.cwd !== null && typeof options.cwd !== 'string') {
        if (typeof URL !== 'undefined' && options.cwd instanceof URL) {
            if (options.cwd.protocol !== 'file:') {
                throw typeError('ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file');
            }

            if (options.cwd.hostname !== '') {
                throw typeError('ERR_INVALID_FILE_URL_HOST',
                    `File URL host must be "localhost" or empty on ${process.platform}`);
            }

            options = { ...options, cwd: decodeURIComponent(options.cwd.pathname) };
        } else {
            throw invalidArg('options.cwd', 'string or an instance of URL', options.cwd);
        }
    }

    for (const key of ['uid', 'gid']) {
        const id = options[key];

        if (id === undefined || id === null) {
            continue;
        }

        if (typeof id !== 'number') {
            throw invalidArg(`options.${key}`, 'number', id);
        }

        if (!Number.isInteger(id) || id < -(2 ** 31) || id > 2 ** 31 - 1) {
            const err = new RangeError(`The value of "options.${key}" is out of range. It must be >= -2147483648 && <= 2147483647. Received ${id}`);

            err.code = 'ERR_OUT_OF_RANGE';

            throw err;
        }
    }

    if (options.signal !== undefined && options.signal !== null &&
        (typeof options.signal !== 'object' || !('aborted' in options.signal))) {
        throw invalidArg('options.signal', 'AbortSignal', options.signal);
    }

    if (options.shell !== undefined && options.shell !== null &&
        typeof options.shell !== 'boolean' && typeof options.shell !== 'string') {
        throw invalidArg('options.shell', 'boolean or string', options.shell);
    }

    if (options.argv0 !== undefined && options.argv0 !== null && typeof options.argv0 !== 'string') {
        throw invalidArg('options.argv0', 'string', options.argv0);
    }

    if (options.detached !== undefined && options.detached !== null && typeof options.detached !== 'boolean') {
        throw invalidArg('options.detached', 'boolean', options.detached);
    }

    for (const arg of [file, ...args]) {
        if (arg.includes('\u0000')) {
            throw typeError('ERR_INVALID_ARG_VALUE',
                "The argument 'args' must be a string without null bytes. Received " + JSON.stringify(arg));
        }
    }

    // A shell turns the command line back into one string for `sh -c`.
    if (options.shell) {
        const command = [file, ...args].join(' ');

        file = typeof options.shell === 'string' ? options.shell : '/bin/sh';
        args = ['-c', command];
    }

    return {
        file,
        args,
        options,
        spawnargs: [typeof options.argv0 === 'string' ? options.argv0 : file, ...args],
        env: environmentPairs(options.env)
    };
}

// stdio as the user wrote it, to one entry per descriptor: 'pipe', a number to
// inherit, or null to ignore.
function normalizeStdio(stdio, sync) {
    if (stdio === undefined || stdio === null) {
        stdio = 'pipe';
    }

    if (typeof stdio === 'string') {
        switch (stdio) {
            case 'pipe':
            case 'overlapped':
                stdio = ['pipe', 'pipe', 'pipe'];
                break;
            case 'ignore':
                stdio = ['ignore', 'ignore', 'ignore'];
                break;
            case 'inherit':
                stdio = ['inherit', 'inherit', 'inherit'];
                break;
            default:
                throw typeError('ERR_INVALID_ARG_VALUE', `The argument 'stdio' is invalid. Received '${stdio}'`);
        }
    } else if (!Array.isArray(stdio)) {
        throw typeError('ERR_INVALID_ARG_VALUE', `The argument 'stdio' is invalid. Received ${String(stdio)}`);
    }

    const out = [];

    for (let i = 0; i < Math.max(stdio.length, 3); i++) {
        let entry = stdio[i];

        if (entry === undefined || entry === null) {
            entry = i < 3 ? 'pipe' : 'ignore';
        }

        if (entry === 'pipe' || entry === 'overlapped') {
            out.push('pipe');
        } else if (entry === 'ignore') {
            out.push(null);
        } else if (entry === 'inherit') {
            out.push(i);
        } else if (typeof entry === 'number' && Number.isInteger(entry) && entry >= 0) {
            out.push(entry);
        } else if (entry === 'ipc') {
            __native.omitted("child_process 'ipc' stdio", 'there is no IPC channel in this runtime; fork() is omitted for the same reason')();
        } else if (typeof entry === 'object' && typeof entry.fd === 'number') {
            out.push(entry.fd);
        } else if (typeof entry === 'object' && entry._handle && typeof entry._handle.fileno === 'function') {
            // A stream of ours given to the child as its descriptor. We have to
            // stop reading it: two readers on one pipe race, and the parent
            // would take bytes the child was started to consume.
            if (typeof entry._stopReading === 'function') {
                entry._stopReading();
                entry.pause();
            }

            out.push(entry._handle.fileno());
        } else {
            throw typeError('ERR_INVALID_ARG_VALUE', `The argument 'stdio' is invalid. Received ${String(entry)}`);
        }
    }

    return sync ? out.slice(0, 3) : out;
}

// --- ChildProcess --------------------------------------------------------------------

class ChildProcess extends EventEmitter {
    constructor() {
        super();

        this.pid = undefined;
        this.exitCode = null;
        this.signalCode = null;
        this.killed = false;
        this.connected = false;
        this.spawnfile = null;
        this.spawnargs = [];
        this.stdin = null;
        this.stdout = null;
        this.stderr = null;
        this.stdio = [];

        this._handle = null;
        this._pendingCloses = 0;
        this._exited = false;
        this._timer = null;
    }

    _spawn({ file, args, options, spawnargs, env }) {
        const stdio = normalizeStdio(options.stdio, false);
        const pipes = stdio.map(entry => (entry === 'pipe' ? netBinding.pipe() : null));

        this.spawnfile = file;
        this.spawnargs = spawnargs;

        let failure = null;

        try {
            this._handle = binding.spawn({
                file,
                args: spawnargs,
                env,
                cwd: options.cwd,
                detached: options.detached === true,
                uid: options.uid,
                gid: options.gid,
                stdio: stdio.map((entry, i) => pipes[i] ?? entry)
            }, (status, signal) => {
                try {
                    this._onExit(status, signal);
                } catch (err) {
                    __native.handleUncaught(err);
                }
            });
        } catch (err) {
            failure = err;
        }

        // The streams exist whether or not the spawn worked, as on Node — a
        // caller that pipes into child.stdin before looking for 'error' should
        // get the error, not a TypeError about null.
        this.stdio = pipes.map((pipe, i) => {
            if (!pipe) {
                return null;
            }

            // A failed spawn never connected its pipes: close the handle and
            // hand back a socket with nothing behind it.
            if (failure) {
                pipe.close(() => {});
            }

            // From our side the child's stdin can only be written and its
            // output only read; past stderr a pipe may go either way.
            const direction = i === 0 ? { readable: false } : i <= 2 ? { writable: false } : {};
            const socket = failure ? new net.Socket(direction) : new net.Socket({ handle: pipe, ...direction });

            this._pendingCloses++;
            socket.once('close', () => {
                this._pendingCloses--;
                this._maybeClose();
            });

            // Errors on a child's stdio are the child going away mid-write;
            // they end the stream, they do not crash the parent.
            if (i === 0) {
                socket.on('error', () => {});
            }

            return socket;
        });

        [this.stdin, this.stdout, this.stderr] = [this.stdio[0] ?? null, this.stdio[1] ?? null, this.stdio[2] ?? null];

        // Node reports these five through 'error', because a caller can do
        // something about them; anything else — EPERM from a uid it may not
        // assume, say — is thrown at the call.
        if (failure && !['EACCES', 'EAGAIN', 'EMFILE', 'ENFILE', 'ENOENT'].includes(failure.code)) {
            for (const socket of this.stdio) {
                if (socket) {
                    socket.destroy();
                }
            }

            throw spawnError(failure.code, failure.errno, 'spawn', file, spawnargs.slice(1));
        }

        if (failure) {
            const err = spawnError(failure.code, failure.errno, 'spawn', file, spawnargs.slice(1));

            for (const socket of this.stdio) {
                if (socket) {
                    socket.destroy();
                }
            }

            // Asynchronously, and through the same exit path a real child
            // takes, so listeners see 'error' and then 'close' with the errno.
            process.nextTick(() => {
                this.emit('error', err);
                this.exitCode = failure.errno;
                this._exited = true;
                this._maybeClose();
            });

            return;
        }

        this.pid = this._handle.pid;
        process.nextTick(() => this.emit('spawn'));

        if (options.timeout > 0) {
            this._timer = setTimeout(() => {
                this._timer = null;
                this.kill(options.killSignal);
            }, options.timeout);
        }

        if (options.signal) {
            const onAbort = () => {
                const err = new Error('The operation was aborted');

                err.name = 'AbortError';
                err.code = 'ABORT_ERR';
                err.cause = options.signal.reason;
                this.kill(options.killSignal);
                this.emit('error', err);
            };

            if (options.signal.aborted) {
                process.nextTick(onAbort);
            } else {
                options.signal.addEventListener('abort', onAbort, { once: true });
                this.once('exit', () => options.signal.removeEventListener('abort', onAbort));
            }
        }
    }

    _onExit(status, signal) {
        if (this._timer) {
            clearTimeout(this._timer);
            this._timer = null;
        }

        if (signal) {
            this.signalCode = signalNames.get(signal) ?? signal;
        } else {
            this.exitCode = status;
        }

        this._handle = null;
        this._exited = true;

        // The child cannot read any more; holding its stdin open would keep
        // 'close' from ever arriving.
        if (this.stdin) {
            this.stdin.destroy();
        }

        this.emit('exit', this.exitCode, this.signalCode);

        // Output nobody is reading would sit in its stream forever, the stream
        // would never end, and 'close' would never come. Node drains it at this
        // point, and so do we: a caller who wanted it had a listener on.
        for (const stream of this.stdio.slice(1)) {
            if (stream && stream.readable && !stream.destroyed) {
                stream.resume();
            }
        }

        this._maybeClose();
    }

    // 'close' is 'exit' plus every stdio stream having closed, so output that
    // was still in flight when the process died is not lost.
    _maybeClose() {
        if (this._exited && this._pendingCloses === 0 && !this._closeEmitted) {
            this._closeEmitted = true;
            this.emit('close', this.exitCode, this.signalCode);
        }
    }

    kill(signal) {
        const signum = toSignal(signal, 'SIGTERM');

        if (!this._handle) {
            return false;
        }

        const result = this._handle.kill(signum);

        if (result === 0) {
            this.killed = true;

            return true;
        }

        // Already gone is an answer, not an error.
        if (result === -constants.ESRCH) {
            return false;
        }

        this.emit('error', spawnError(`E${result}`, result, 'kill', this.spawnfile, []));

        return false;
    }

    ref() {
        if (this._handle) {
            this._handle.ref();
        }
    }

    unref() {
        if (this._handle) {
            this._handle.unref();
        }
    }

    [Symbol.dispose]() {
        if (!this.killed) {
            this.kill();
        }
    }
}

// new ChildProcess().spawn({ file, args, ... }) — undocumented, and used.
ChildProcess.prototype.spawn = function spawnWith(options) {
    if (options === null || typeof options !== 'object') {
        throw invalidArg('options', 'object', options);
    }

    if (typeof options.file !== 'string') {
        throw invalidArg('options.file', 'string', options.file);
    }

    if (options.envPairs !== undefined && !Array.isArray(options.envPairs)) {
        throw invalidArg('options.envPairs', 'Array', options.envPairs);
    }

    if (options.args !== undefined && !Array.isArray(options.args)) {
        throw invalidArg('options.args', 'Array', options.args);
    }

    const args = options.args ?? [options.file];

    this._spawn({
        file: options.file,
        args: args.slice(1),
        options,
        spawnargs: args,
        env: options.envPairs ?? environmentPairs(options.env)
    });
};

ChildProcess.prototype.send = __native.omitted('child.send',
    'there is no IPC channel in this runtime; fork() is omitted for the same reason');
ChildProcess.prototype.disconnect = function disconnect() {};

function spawn(file, args, options) {
    const normalized = normalizeSpawn(file, args, options);
    const child = new ChildProcess();

    child._spawn(normalized);

    return child;
}

// --- exec and execFile ---------------------------------------------------------------

const DEFAULT_MAX_BUFFER = 1024 * 1024;

function execFile(file, args, options, callback) {
    if (typeof args === 'function') {
        callback = args;
        args = [];
        options = {};
    } else if (typeof options === 'function') {
        callback = options;

        if (Array.isArray(args) || args === null || args === undefined) {
            options = {};
        } else {
            options = args;
            args = [];
        }
    } else if (args !== null && args !== undefined && !Array.isArray(args) && typeof args === 'object') {
        options = args;
        args = [];
    }

    if (callback !== undefined && callback !== null && typeof callback !== 'function') {
        throw invalidArg('callback', 'function', callback);
    }

    options = { encoding: 'utf8', timeout: 0, maxBuffer: DEFAULT_MAX_BUFFER, killSignal: 'SIGTERM', ...options };

    if (!(options.timeout >= 0)) {
        const err = new RangeError(`The value of "timeout" is out of range. It must be an unsigned integer. Received ${options.timeout}`);

        err.code = 'ERR_OUT_OF_RANGE';

        throw err;
    }

    if (!(options.maxBuffer >= 0)) {
        const err = new RangeError(`The value of "options.maxBuffer" is out of range. It must be a positive number. Received ${options.maxBuffer}`);

        err.code = 'ERR_OUT_OF_RANGE';

        throw err;
    }

    toSignal(options.killSignal, 'SIGTERM');

    // exec's own timeout handling, below, needs to know *why* the child died;
    // spawn's would only kill it.
    const child = spawn(file, args ?? [], { ...options, timeout: 0 });
    const command = [file, ...(args ?? [])].join(' ');
    const chunks = { stdout: [], stderr: [] };
    const sizes = { stdout: 0, stderr: 0 };
    let killed = false;
    let finished = false;
    let failure = null;
    let timer = null;

    const textual = Boolean(options.encoding) && options.encoding !== 'buffer' && Buffer.isEncoding(options.encoding);

    // What comes back is decided by what the streams produced, not by the
    // option: a caller may set an encoding on child.stdout themselves, and an
    // encoding nobody recognizes means buffers, as it does on Node.
    const decode = name => {
        if (chunks[name].length > 0 && typeof chunks[name][0] === 'string') {
            return chunks[name].join('');
        }

        const data = Buffer.concat(chunks[name]);

        return textual ? data.toString(options.encoding) : data;
    };

    const finish = (code, signal) => {
        if (finished) {
            return;
        }

        finished = true;

        if (timer) {
            clearTimeout(timer);
        }

        if (!callback) {
            return;
        }

        const stdout = decode('stdout');
        const stderr = decode('stderr');

        if (!failure && code === 0 && signal === null) {
            callback(null, stdout, stderr);

            return;
        }

        if (!failure) {
            failure = new Error(`Command failed: ${command}\n${stderr}`);
            failure.code = code;
            failure.killed = child.killed || killed;
            failure.signal = signal;
        }

        failure.cmd = command;
        failure.stdout = stdout;
        failure.stderr = stderr;
        callback(failure, stdout, stderr);
    };

    // The shell dies of the signal and what it was running may not, and that
    // still has the other end of these. Waiting for it to finish is what the
    // timeout was there to prevent.
    const hangUp = () => {
        child.stdout?.destroy();
        child.stderr?.destroy();
    };

    const kill = () => {
        hangUp();
        killed = true;

        try {
            child.kill(options.killSignal);
        } catch (err) {
            failure = failure ?? err;
        }
    };

    for (const name of ['stdout', 'stderr']) {
        const stream = child[name];

        if (!stream) {
            continue;
        }

        // With an encoding the streams themselves produce strings — a caller
        // listening on child.stdout sees text, and a multi-byte character
        // split across two reads is reassembled rather than mangled.
        if (textual) {
            stream.setEncoding(options.encoding);
        }

        stream.on('data', chunk => {
            // Node's arithmetic, kept exactly: the budget is counted in bytes
            // but a string is cut at that many *characters*. Odd, and relied on.
            const isString = typeof chunk === 'string';
            const length = isString ? Buffer.byteLength(chunk) : chunk.length;

            sizes[name] += length;

            if (sizes[name] > options.maxBuffer) {
                const room = options.maxBuffer - (sizes[name] - length);

                chunks[name].push(chunk.slice(0, room));

                if (!failure) {
                    failure = new RangeError(`${name} maxBuffer length exceeded`);
                    failure.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
                    kill();
                }
            } else {
                chunks[name].push(chunk);
            }
        });
    }

    if (options.timeout > 0) {
        timer = setTimeout(() => {
            timer = null;
            kill();
        }, options.timeout);
    }

    child.on('close', finish);
    child.on('error', err => {
        failure = failure ?? err;

        // A spawn that never started still reports through 'close'; anything
        // else that errors has to be finished here.
        if (child.pid !== undefined) {
            hangUp();
            finish(null, null);
        }
    });

    return child;
}

function exec(command, options, callback) {
    if (typeof command !== 'string') {
        throw invalidArg('command', 'string', command);
    }

    if (typeof options === 'function') {
        callback = options;
        options = {};
    }

    const child = execFile(command, [], { ...options, shell: options?.shell || true }, callback);

    return child;
}

// util.promisify(exec) resolves to { stdout, stderr } and leaves them on the
// error when it rejects, with the child reachable on the promise.
function promisifyExec(fn) {
    return (...args) => {
        let child;
        const promise = new Promise((resolve, reject) => {
            child = fn(...args, (err, stdout, stderr) => {
                if (err) {
                    err.stdout = stdout;
                    err.stderr = stderr;
                    reject(err);
                } else {
                    resolve({ stdout, stderr });
                }
            });
        });

        promise.child = child;

        return promise;
    };
}

Object.defineProperty(exec, kPromisify, { value: promisifyExec(exec) });
Object.defineProperty(execFile, kPromisify, { value: promisifyExec(execFile) });

// --- the synchronous family --------------------------------------------------------------

function toInput(input) {
    if (input === undefined || input === null) {
        return undefined;
    }

    if (typeof input === 'string') {
        return Buffer.from(input);
    }

    if (ArrayBuffer.isView(input)) {
        return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }

    throw invalidArg('options.stdio[0]', 'Buffer, TypedArray, DataView or string', input);
}

function spawnSync(file, args, options) {
    const normalized = normalizeSpawn(file, args, options);
    const opts = normalized.options;
    const stdio = normalizeStdio(opts.stdio, true);
    const killSignal = toSignal(opts.killSignal, 'SIGTERM');

    if (opts.timeout !== undefined && !(opts.timeout >= 0)) {
        const err = new RangeError(`The value of "timeout" is out of range. It must be an unsigned integer. Received ${opts.timeout}`);

        err.code = 'ERR_OUT_OF_RANGE';

        throw err;
    }

    const raw = binding.spawnSync({
        file: normalized.file,
        args: normalized.spawnargs,
        env: normalized.env,
        cwd: opts.cwd,
        detached: opts.detached === true,
        uid: opts.uid,
        gid: opts.gid,
        stdio,
        input: toInput(opts.input),
        timeout: opts.timeout ?? 0,
        maxBuffer: opts.maxBuffer ?? DEFAULT_MAX_BUFFER,
        killSignal
    });

    const encode = (bytes, index) => {
        if (stdio[index] !== 'pipe') {
            return null;
        }

        const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

        return opts.encoding && opts.encoding !== 'buffer' ? buffer.toString(opts.encoding) : buffer;
    };

    const result = {};
    const spawnFailed = raw.error !== null && raw.pid === 0;

    if (raw.error !== null) {
        result.error = spawnError(raw.error, raw.errno, 'spawnSync', normalized.file, normalized.spawnargs.slice(1));
    }

    result.status = raw.status;
    result.signal = raw.signal === null ? null : signalNames.get(raw.signal) ?? raw.signal;
    result.output = spawnFailed ? null : [null, encode(raw.stdout, 1), encode(raw.stderr, 2)];
    result.pid = raw.pid;
    // undefined, not null, when the spawn failed: Node reads them off an
    // output array that is not there.
    result.stdout = spawnFailed ? undefined : result.output[1];
    result.stderr = spawnFailed ? undefined : result.output[2];

    return result;
}

function checkSyncResult(result, command) {
    if (result.error) {
        throw Object.assign(result.error, result, { error: result.error });
    }

    if (result.status !== 0) {
        const stderr = result.stderr ? result.stderr.toString() : '';
        const err = new Error(`Command failed: ${command}${stderr ? `\n${stderr}` : ''}`);

        throw Object.assign(err, result);
    }

    return result.stdout;
}

// execSync and execFileSync let the child's stderr through to ours unless the
// caller asked for it, which is what makes a failing command visible.
function syncWithStderr(file, args, options, command) {
    const inheritStderr = !options || options.stdio === undefined || options.stdio === null;
    const result = spawnSync(file, args, options);

    if (inheritStderr && result.stderr && result.stderr.length > 0) {
        process.stderr.write(result.stderr);
    }

    return checkSyncResult(result, command);
}

function execFileSync(file, args, options) {
    if (args !== null && args !== undefined && !Array.isArray(args) && typeof args === 'object') {
        options = args;
        args = [];
    }

    return syncWithStderr(file, args ?? [], options, [file, ...(args ?? [])].join(' '));
}

function execSync(command, options) {
    if (typeof command !== 'string') {
        throw invalidArg('command', 'string', command);
    }

    return syncWithStderr(command, [], { ...options, shell: options?.shell || true }, command);
}

module.exports = {
    ChildProcess,
    spawn,
    exec,
    execFile,
    spawnSync,
    execSync,
    execFileSync,
    fork: __native.omitted('child_process.fork',
        'it needs an IPC channel this runtime has no path to, and on a 64 MB board a second runtime per child is not a thing to encourage'),
    _forkChild: () => {}
};
