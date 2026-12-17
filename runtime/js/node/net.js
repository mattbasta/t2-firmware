// node:net — sockets as streams.
//
// Socket is a stream.Duplex over the libuv handles in runtime/src/net.c, which
// is the whole reason the handles are first-party. Building on txiki's public
// PipeSocket would have meant WHATWG streams with no ref, unref or cork; here
// cork/uncork and _writev arrive free from the stream module, so a corked
// batch becomes one uv_write with several buffers and one writev() syscall.
// That is exactly what tessel-export.js does around every SPI command batch,
// and its unref() on the spid socket is why a Tessel script exits at all.
//
// See runtime/docs/phase2-plan.md §2.

'use strict';

const { Duplex, addAbortSignal } = require('stream');
const EventEmitter = require('events');

const binding = __native.net;

// --- address helpers ---------------------------------------------------------

const IPv4_SEGMENT = '(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])';
const IPv4_RE = new RegExp(`^(?:${IPv4_SEGMENT}\\.){3}${IPv4_SEGMENT}$`);
const IPv6_SEGMENT = '(?:[0-9a-fA-F]{1,4})';
const IPv6_RE = new RegExp(
    '^(?:' +
    `(?:${IPv6_SEGMENT}:){7}(?:${IPv6_SEGMENT}|:)|` +
    `(?:${IPv6_SEGMENT}:){6}(?::${IPv6_SEGMENT}|:)|` +
    `(?:${IPv6_SEGMENT}:){5}(?:(?::${IPv6_SEGMENT}){1,2}|:)|` +
    `(?:${IPv6_SEGMENT}:){4}(?:(?::${IPv6_SEGMENT}){1,3}|:)|` +
    `(?:${IPv6_SEGMENT}:){3}(?:(?::${IPv6_SEGMENT}){1,4}|:)|` +
    `(?:${IPv6_SEGMENT}:){2}(?:(?::${IPv6_SEGMENT}){1,5}|:)|` +
    `(?:${IPv6_SEGMENT}:){1}(?:(?::${IPv6_SEGMENT}){1,6}|:)|` +
    `(?::(?:(?::${IPv6_SEGMENT}){1,7}|:))` +
    ')(?:%[0-9a-zA-Z-.:]{1,})?$'
);

function isIPv4(value) {
    return IPv4_RE.test(value);
}

function isIPv6(value) {
    return IPv6_RE.test(value);
}

function isIP(value) {
    if (isIPv4(value)) {
        return 4;
    }

    if (isIPv6(value)) {
        return 6;
    }

    return 0;
}

// Node's "Received ..." suffix; see the same helper in fs.js for why it is local.
function describeReceived(value) {
    if (value === null || value === undefined) {
        return ` Received ${value}`;
    }

    if (typeof value === 'function') {
        return ` Received function ${value.name}`;
    }

    if (typeof value === 'object') {
        return value.constructor && value.constructor.name
            ? ` Received an instance of ${value.constructor.name}`
            : ' Received an object';
    }

    const shown = typeof value === 'string' ? `'${value}'` : String(value);

    return ` Received type ${typeof value} (${shown})`;
}

function invalidArg(name, expected, actual) {
    const err = new TypeError(`The "${name}" argument must be of type ${expected}.${describeReceived(actual)}`);

    err.code = 'ERR_INVALID_ARG_TYPE';

    return err;
}

// A port is an integer in [0, 65535], as a number or a numeric string. Checked
// here because the handle would not refuse a bad one: it takes the low sixteen
// bits, so port 99999 silently became a connection to port 34463.
function validatePort(port, name = 'Port') {
    const ok =
        (typeof port === 'number' || (typeof port === 'string' && port.trim().length > 0)) &&
        +port === (+port >>> 0) &&
        +port <= 0xffff;

    if (!ok) {
        const shown = typeof port === 'string' ? `'${port}'` : String(port);
        const err = new RangeError(`${name} should be >= 0 and < 65536. Received type ${typeof port} (${shown}).`);

        err.code = 'ERR_SOCKET_BAD_PORT';

        throw err;
    }

    return +port;
}

// Node's net errors name the endpoint: "connect ECONNREFUSED 127.0.0.1:80",
// with address and port as properties. Era code prints the message and modern
// code reads the properties.
function withEndpoint(err, syscall, address, port, detailed) {
    const where = port === undefined || port === null ? address : `${address}:${port}`;

    // The primitive's message is "CODE: description, syscall".
    const description = err.message.slice(err.code.length + 2, err.message.lastIndexOf(', '));

    err.message = detailed ? `${syscall} ${err.code}: ${description} ${where}` : `${syscall} ${err.code} ${where}`;
    err.syscall = syscall;
    err.address = address;

    if (port !== undefined && port !== null) {
        err.port = port;
    }

    return err;
}

// A callback reaching us from a libuv callback has nowhere to throw, so
// everything installed on a handle is wrapped and routed the way Node routes an
// exception out of an I/O callback.
function guard(fn) {
    return function (...args) {
        try {
            fn(...args);
        } catch (err) {
            __native.handleUncaught(err);
        }
    };
}

// The same, for callbacks only ever entered from the loop, with none of the
// user's code on the stack. Node runs ticks and promise jobs after each of
// these, so one chunk's are done before the next chunk arrives.
function guardFromLoop(fn) {
    const guarded = guard(fn);

    return function (...args) {
        guarded(...args);
        __native.afterCallback();
    };
}

function toBuffer(chunk, encoding) {
    return typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8') : chunk;
}


// Socket and Server are constructor functions with their methods written as
// class bodies. Functions, because they predate classes and a decade of code
// depends on it: they are called without `new`, and inherited from with
// `net.Socket.call(this)` and util.inherits — as Node's own http.Server does.
// An ES class refuses both. They can still be extended by one.
function inherit(Ctor, Parent, methods) {
    const { constructor: _, ...descriptors } = Object.getOwnPropertyDescriptors(methods.prototype);

    Object.setPrototypeOf(Ctor, Parent);
    Object.setPrototypeOf(Ctor.prototype, Parent.prototype);
    Object.defineProperties(Ctor.prototype, descriptors);
}

const kNormalized = Symbol('normalizedArgs');

// connect() and createConnection() arguments, as [options, callback]. Marked,
// because http.Agent normalizes once and passes the pair on. A numeric string is
// a port, not a path — `server.listen(process.env.PORT)` has always worked.
function normalizeArgs(args) {
    const [first, second] = args;
    const last = args[args.length - 1];
    let options = {};

    if (typeof first === 'object' && first !== null) {
        options = first;
    } else if (typeof first === 'string' && !(Number(first) >= 0)) {
        options.path = first;
    } else if (args.length > 0) {
        options.port = first;

        if (typeof second === 'string') {
            options.host = second;
        }
    }

    const pair = [options, typeof last === 'function' ? last : null];

    pair[kNormalized] = true;

    return pair;
}

// --- Socket ------------------------------------------------------------------

function Socket(options) {
    if (!(this instanceof Socket)) {
        return new Socket(options);
    }

    if (typeof options === 'number') {
        options = { fd: options };
    }

    const opts = typeof options === 'object' && options !== null ? options : {};

    // allowHalfOpen is handed to Duplex as true and enforced here instead.
    // Duplex arms its auto-end with a single once('end'), which the first
    // connection uses up — and a net.Socket can be connected again after it
    // closes, so the rule has to outlive one connection.
    Duplex.call(this, {
        allowHalfOpen: true,
        autoDestroy: true,
        // 'close' carries had_error, so _destroy emits it.
        emitClose: false,
        decodeStrings: false,
        readable: opts.readable,
        writable: opts.writable,
        readableHighWaterMark: opts.readableHighWaterMark,
        writableHighWaterMark: opts.writableHighWaterMark
    });

    this._handle = opts.handle ?? null;
    this._pendingConnect = null;
    this._reading = false;
    this._wantRead = false;
    this._refed = true;

    // One-directional sockets exist: the parent's end of a child's stdin can
    // only be written, and libuv refuses to read from it at all.
    this._canRead = opts.readable !== false;

    // manualStart: do not read until something consumes. process.stdin
    // needs it — a handle that is reading holds the loop open, and merely
    // touching process.stdin must not keep a program alive.
    this._manualStart = opts.manualStart === true;

    this.allowHalfOpen = opts.allowHalfOpen === true;
    this.on('end', () => {
        // A tick later, as Duplex does it: the caller's own 'end' listeners
        // still see a writable socket and may send a last word.
        process.nextTick(() => {
            if (!this.allowHalfOpen && !this.writableEnded && !this.destroyed) {
                this.end();
            }
        });
    });

    this.connecting = false;
    this.bytesRead = 0;
    this._bytesDispatched = 0;
    this.remoteAddress = undefined;
    this.remotePort = undefined;
    this.remoteFamily = undefined;
    this.localAddress = undefined;
    this.localPort = undefined;
    this.localFamily = undefined;

    this._timeoutHandle = null;
    this._pendingBytes = 0;
    this._server = null;
    this._onread = null;
    this._resetting = false;

    // Asked for before there is a handle to apply them to, and kept.
    this._noDelay = opts.noDelay === true;
    this._keepAlive = opts.keepAlive === true ? [true, Math.floor((opts.keepAliveInitialDelay ?? 0) / 1000)] : null;

    if (opts.signal) {
        addAbortSignal(opts.signal, this);
    }

    if (this._handle) {
        this._afterConnect(false);
    } else if (opts.fd !== undefined) {
        this._handle = binding.guess(opts.fd) === 'tcp' ? binding.tcp() : binding.pipe();
        this._handle.open(opts.fd);
        this._afterConnect(false);
    }
}

inherit(Socket, Duplex, class {
    // --- connecting ----------------------------------------------------------

    connect(...args) {
        let [options, connectListener] = args[0]?.[kNormalized] ? args[0] : normalizeArgs(args);

        // Validate before anything is scheduled, so a bad port is an error at
        // the call rather than a connection to somewhere else.
        if (!options.path) {
            if (options.port === undefined) {
                const err = new TypeError('The "options" or "port" or "path" argument must be specified');

                err.code = 'ERR_MISSING_ARGS';

                throw err;
            }

            options = { ...options, port: validatePort(options.port) };

            if (options.localAddress && isIP(options.localAddress) === 0) {
                throw Object.assign(new TypeError(`Invalid IP address: ${options.localAddress}`), {
                    code: 'ERR_INVALID_IP_ADDRESS'
                });
            }
        }

        if (options.lookup !== undefined && typeof options.lookup !== 'function') {
            throw invalidArg('options.lookup', 'function', options.lookup);
        }

        // A net.Socket outlives its connection: code reconnects the same object
        // from its own 'close' handler. Without this the stream stays destroyed,
        // so the new handle connects and then nothing reads from it.
        if (this.destroyed) {
            this._undestroy();
            this._handle = null;
            this._server = null;
            this._reading = false;
            this._wantRead = false;
            this.bytesRead = 0;
            this._bytesDispatched = 0;
        }

        if (connectListener) {
            this.once('connect', connectListener);
        }

        this.connecting = true;

        if (options.path) {
            this._adopt(binding.pipe());
            this._connectHandle(options.path, undefined);
        } else if (isIP(options.host ?? '') !== 0) {
            this._adopt(binding.tcp());
            this._connectHandle(options.host, options.port, options);
        } else {
            // A name, so it has to be resolved first — the one asynchronous step
            // before the connect itself. options.lookup replaces the resolver,
            // which is how callers pin, cache or fake DNS.
            const host = options.host ?? 'localhost';
            const family = options.family ?? 0;

            const resolved = guard((err, address, addressFamily) => {
                // Destroyed while the lookup was out: there is nothing to
                // connect, and `connecting` must not be left stuck on.
                if (!this.connecting || this.destroyed) {
                    this.connecting = false;

                    return;
                }

                this.emit('lookup', err ?? null, address, addressFamily, host);

                if (err) {
                    this.connecting = false;
                    this.destroy(err);

                    return;
                }

                if (isIP(address) === 0) {
                    const invalid = new TypeError(`Invalid IP address: ${address}`);

                    invalid.code = 'ERR_INVALID_IP_ADDRESS';
                    this.connecting = false;
                    this.destroy(invalid);

                    return;
                }

                this._adopt(binding.tcp());
                this._connectHandle(address, options.port, options);
            });

            // dns is required here rather than at the top: it requires net for
            // isIP, and most sockets on this board are Unix sockets that never
            // resolve anything.
            const lookup = options.lookup ?? require('dns').lookup;

            lookup(host, { family, hints: options.hints ?? 0, all: false }, resolved);
        }

        return this;
    }

    // Takes ownership of a handle, applying an unref() that arrived before
    // there was anything to unref.
    _adopt(handle) {
        this._handle = handle;

        if (!this._refed) {
            handle.unref();
        }
    }

    _connectHandle(target, port, { localAddress, localPort } = {}) {
        if (localAddress || localPort) {
            const from = localAddress || (isIP(target) === 6 ? '::' : '0.0.0.0');

            try {
                this._handle.bind(from, localPort ?? 0);
            } catch (err) {
                this.connecting = false;
                this.destroy(withEndpoint(err, 'bind', from, localPort, false));

                return;
            }
        }

        this._handle.connect(String(target), port ?? 0, guard(err => {
            this.connecting = false;

            if (err) {
                this.destroy(withEndpoint(err, 'connect', String(target), port, false));

                return;
            }

            this._afterConnect(true);
        }));
    }

    _afterConnect(emit) {
        const local = this._handle.sockname(false);
        const remote = this._handle.sockname(true);

        if (local) {
            this.localAddress = local.address;
            this.localPort = local.port;
            this.localFamily = local.family;
        }

        if (remote) {
            this.remoteAddress = remote.address;
            this.remotePort = remote.port;
            this.remoteFamily = remote.family;
        }

        if (this._noDelay) {
            this._handle.setNoDelay(true);
        }

        if (this._keepAlive) {
            this._handle.setKeepAlive(...this._keepAlive);
        }

        if (emit) {
            this.emit('connect');
            this.emit('ready');
        }

        // Anything the writable side buffered while connecting can go now, and
        // a _read() that arrived early can start.
        if (this._wantRead) {
            this._wantRead = false;
            this._startReading();
        }

        // Node does this too, and it is not an optimization: a socket nobody
        // reads still has to notice that the peer went away. Without it the
        // handle never starts, EOF is never delivered, 'end' and 'close' never
        // fire, and a server holding such a connection never finishes closing.
        // read(0) starts the handle without consuming anything.
        if (this._canRead && !this._manualStart) {
            this.read(0);
        }
    }

    // --- reading -------------------------------------------------------------

    _startReading() {
        if (this._reading || !this._handle || this.destroyed) {
            return;
        }

        this._reading = true;

        this._handle.startRead(guardFromLoop((chunk, err) => {
            // http.Agent, watching a connection nobody is using: anything that
            // arrives on it now, the end included, means it cannot be reused.
            if (this._onread) {
                this._onread();

                return;
            }

            if (err) {
                this.destroy(err);

                return;
            }

            if (chunk === null) {
                // EOF. push(null) ends the readable side; Duplex takes care of
                // ending the writable side too unless allowHalfOpen.
                this.push(null);

                // And then a nudge. A pushed EOF does not become an 'end'
                // event on its own: something has to read() and find the buffer
                // drained. Without this a socket nobody consumes sits
                // ended-but-silent forever, and a server waiting on that
                // connection never finishes closing.
                //
                // Streams do not end by themselves in this situation, in any
                // version; Node's own net.Socket does the same kick.
                this.read(0);

                return;
            }

            this.bytesRead += chunk.length;
            this._unrefTimer();

            // Node's Buffer, not a bare Uint8Array: era code calls toString()
            // and the read* family on what it gets from a socket.
            if (!this.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length))) {
                this._stopReading();
            }
        }));
    }

    _stopReading() {
        if (!this._reading || !this._handle) {
            return;
        }

        this._reading = false;
        this._handle.stopRead();
    }

    _read() {
        if (!this._canRead) {
            return;
        }

        if (this.connecting || !this._handle) {
            this._wantRead = true;

            return;
        }

        this._startReading();
    }

    // --- writing -------------------------------------------------------------

    _write(chunk, encoding, callback) {
        this._writev([{ chunk, encoding }], callback);
    }

    // Corked batches arrive here as a list and go out as one uv_write. This is
    // the path tessel-export.js leans on around every SPI command batch.
    _writev(chunks, callback) {
        if (this.connecting) {
            // Destroyed first, the write still has to be answered.
            const closed = () => callback(Object.assign(
                new Error('Socket closed before the connection was established'),
                { code: 'ERR_SOCKET_CLOSED_BEFORE_CONNECTION' }));

            this._pendingBytes = chunks.reduce((sum, { chunk, encoding }) =>
                sum + (typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding) : chunk.length), 0);
            this.once('close', closed);
            this.once('connect', () => {
                this._pendingBytes = 0;
                this.removeListener('close', closed);
                this._writev(chunks, callback);
            });

            return;
        }

        if (!this._handle || this.destroyed) {
            callback(Object.assign(new Error('Socket is closed'), { code: 'ERR_SOCKET_CLOSED' }));

            return;
        }

        const buffers = chunks.map(({ chunk, encoding }) => toBuffer(chunk, encoding));
        let total = 0;

        for (const buffer of buffers) {
            total += buffer.length;
        }

        this._unrefTimer();

        // The handle calls back exactly once whether or not the write went out
        // inline, so there is only one completion path to get right here.
        try {
            this._handle.write(buffers, guard(err => {
                callback(err);
            }));
            this._bytesDispatched += total;
        } catch (err) {
            callback(err);
        }
    }

    _final(callback) {
        // end() before the connection exists must still send a FIN once it
        // does. Finishing now would report 'finish' and then connect anyway,
        // with nothing left to shut the socket down — it stayed open forever.
        if (this.connecting) {
            this.once('connect', () => this._final(callback));

            return;
        }

        if (!this._handle || this.destroyed) {
            callback();

            return;
        }

        // A shutdown still in flight when the handle closes comes back
        // ECANCELED, and a peer that has already gone gives ENOTCONN or EPIPE —
        // as does a socket that was never writable, like our end of a child's
        // stdout. None of those is a failure of end(): the writable side is
        // finished either way, and reporting them would turn an ordinary close
        // race into an 'error' on the socket.
        const finished = err => {
            if (err && !['ECANCELED', 'ENOTCONN', 'EPIPE'].includes(err.code)) {
                callback(err);
            } else {
                callback(null);
            }
        };

        try {
            this._handle.shutdown(guard(finished));
        } catch (err) {
            // Refused outright rather than failing later; same answer.
            finished(err);
        }
    }

    _destroy(err, callback) {
        this.connecting = false;
        this._stopReading();
        this._clearTimeout();

        const handle = this._handle;
        const server = this._server;
        const closed = () => this.emit('close', Boolean(err));

        this._handle = null;
        this._server = null;

        if (handle && this._resetting) {
            handle.closeReset(guard(closed));
        } else if (handle) {
            handle.close(guard(closed));
        } else {
            process.nextTick(closed);
        }

        // The callback reports the error, and 'error' comes before 'close'.
        callback(err);

        if (server) {
            server._connections--;
            server._maybeEmitClose();
        }
    }

    // --- the rest ------------------------------------------------------------

    // Close with a RST instead of a FIN: the peer sees ECONNRESET at once.
    resetAndDestroy() {
        if (this._handle && !this._handle.closeReset) {
            throw Object.assign(new TypeError('This handle type cannot be sent'), {
                code: 'ERR_INVALID_HANDLE_TYPE'
            });
        }

        if (!this._handle && !this.connecting) {
            this.destroy(Object.assign(new Error('Socket is closed'), { code: 'ERR_SOCKET_CLOSED' }));

            return this;
        }

        this._resetting = true;

        // Nothing to reset until there is a connection.
        if (this.connecting) {
            this.once('connect', () => this.destroy());
        } else {
            this.destroy();
        }

        return this;
    }

    destroySoon() {
        if (this.writable) {
            this.end();
        }

        if (this.writableFinished) {
            this.destroy();
        } else {
            this.once('finish', () => this.destroy());
        }
    }

    address() {
        if (!this._handle) {
            return {};
        }

        return this._handle.sockname(false) ?? {};
    }

    setNoDelay(enable) {
        enable = enable === undefined || Boolean(enable);

        if (this._handle && !this.connecting && enable !== this._noDelay) {
            this._handle.setNoDelay(enable);
        }

        this._noDelay = enable;

        return this;
    }

    setKeepAlive(enable, initialDelay) {
        if (enable !== null && typeof enable === 'object') {
            ({ enable, initialDelay } = enable);
        }

        this._keepAlive = [Boolean(enable), ~~(initialDelay / 1000)];

        if (this._handle && !this.connecting) {
            this._handle.setKeepAlive(...this._keepAlive);
        }

        return this;
    }

    // Node's socket timeout is an inactivity timer that only emits — it does not
    // close the socket. Era code relies on being the one to decide.
    setTimeout(msecs, callback) {
        if (typeof msecs !== 'number') {
            throw invalidArg('msecs', 'number', msecs);
        }

        if (!(msecs >= 0) || !Number.isFinite(msecs)) {
            const err = new RangeError(`The value of "msecs" is out of range. It must be a non-negative finite number. Received ${msecs}`);

            err.code = 'ERR_OUT_OF_RANGE';

            throw err;
        }

        if (callback !== undefined && typeof callback !== 'function') {
            throw invalidArg('callback', 'function', callback);
        }

        // Nothing will ever be idle on a destroyed socket, so there is nothing
        // to time out; arming a timer here fired 'timeout' on it.
        if (this.destroyed) {
            return this;
        }

        this.timeout = msecs;
        this._clearTimeout();

        if (msecs === 0) {
            if (callback) {
                this.removeListener('timeout', callback);
            }

            return this;
        }

        this._timeoutHandle = setTimeout(() => this.emit('timeout'), msecs);
        this._timeoutHandle.unref();

        if (callback) {
            this.once('timeout', callback);
        }

        return this;
    }

    // Activity: the inactivity timer starts again. Node's name for it, because
    // http calls it.
    _unrefTimer() {
        if (this._timeoutHandle) {
            this._timeoutHandle.refresh();
        }
    }

    _clearTimeout() {
        if (this._timeoutHandle) {
            clearTimeout(this._timeoutHandle);
            this._timeoutHandle = null;
        }
    }

    // Remembered as well as applied: called before the handle exists — while a
    // hostname is still resolving, or before listen() — the request would
    // otherwise be lost and the process held open by a socket its owner had
    // explicitly let go of.
    ref() {
        this._refed = true;

        if (this._handle) {
            this._handle.ref();
        }

        return this;
    }

    unref() {
        this._refed = false;

        if (this._handle) {
            this._handle.unref();
        }

        return this;
    }
});

// Everything written, including what is still waiting to go out.
Object.defineProperty(Socket.prototype, 'bytesWritten', {
    configurable: true,
    enumerable: true,
    get() {
        let bytes = this._bytesDispatched;

        // A write still in flight is in writableLength's count but has been
        // dispatched, so it is the queue that has to be added up.
        for (const { chunk, encoding } of this._writableState.getBuffer()) {
            bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding) : chunk.length;
        }

        return bytes + this._pendingBytes;
    }
});

Object.defineProperty(Socket.prototype, 'pending', {
    configurable: true,
    get() {
        return !this._handle || this.connecting;
    }
});

Object.defineProperty(Socket.prototype, 'readyState', {
    configurable: true,
    get() {
        if (this.connecting) {
            return 'opening';
        }

        if (this.readable && this.writable) {
            return 'open';
        }

        if (this.readable) {
            return 'readOnly';
        }

        if (this.writable) {
            return 'writeOnly';
        }

        return 'closed';
    }
});

Object.defineProperty(Socket.prototype, 'bufferSize', {
    configurable: true,
    get() {
        return this.writableLength;
    }
});

// --- Server ------------------------------------------------------------------

function Server(options, connectionListener) {
    if (!(this instanceof Server)) {
        return new Server(options, connectionListener);
    }

    EventEmitter.call(this);

    if (typeof options === 'function') {
        connectionListener = options;
        options = {};
    }

    if (options !== undefined && options !== null && typeof options !== 'object') {
        throw invalidArg('options', 'object', options);
    }

    options ??= {};
    this.allowHalfOpen = options.allowHalfOpen === true;
    this.pauseOnConnect = options.pauseOnConnect === true;
    this.noDelay = Boolean(options.noDelay);
    this.keepAlive = Boolean(options.keepAlive);
    this.keepAliveInitialDelay = ~~(options.keepAliveInitialDelay / 1000);
    this.highWaterMark = options.highWaterMark;
    this._handle = null;
    this._connections = 0;
    this._closed = false;
    this._refed = true;
    this.listening = false;
    this.maxConnections = undefined;

    if (connectionListener) {
        this.on('connection', connectionListener);
    }
}

inherit(Server, EventEmitter, class {
    listen(...args) {
        let options = args[0];
        const callback = args.find(a => typeof a === 'function');

        if (typeof options === 'number' || (typeof options === 'string' && Number(options) >= 0)) {
            options = { port: options, host: typeof args[1] === 'string' ? args[1] : undefined };
        } else if (typeof options === 'string') {
            options = { path: options };
        } else if (typeof options !== 'object' || options === null) {
            options = { port: 0 };
        }

        if (!options.path && options.port !== undefined && options.port !== null) {
            options = { ...options, port: validatePort(options.port, 'options.port') };
        }

        const backlog = args.find((a, i) => i > 0 && typeof a === 'number') ?? options.backlog ?? 511;

        if (callback) {
            this.once('listening', callback);
        }

        // With no host, Node listens on the unspecified IPv6 address, which on
        // Linux accepts IPv4 too — so "localhost" reaches the server whichever
        // family it resolves to — and falls back to IPv4 only where there is no
        // IPv6 at all.
        // An existing descriptor. Identified before a handle is opened on it:
        // closing a handle that turned out to be the wrong kind closes the
        // descriptor, which here may well be stdin.
        if (typeof options.fd === 'number') {
            const kind = binding.guess(options.fd);

            if (kind !== 'tcp' && kind !== 'pipe') {
                const err = Object.assign(new Error('listen EINVAL: invalid argument'), {
                    code: 'EINVAL', errno: -22, syscall: 'listen'
                });

                process.nextTick(() => this.emit('error', err));

                return this;
            }

            try {
                const handle = kind === 'tcp' ? binding.tcp() : binding.pipe();

                handle.open(options.fd);
                handle.listen(backlog, guardFromLoop(err => this._onConnection(err)));
                this._adoptHandle(handle);
            } catch (err) {
                process.nextTick(() => this.emit('error', err));

                return this;
            }

            this.listening = true;
            process.nextTick(() => this.emit('listening'));

            return this;
        }

        const candidates = options.path ? [options.path] : options.host ? [options.host] : ['::', '0.0.0.0'];
        const port = options.path ? undefined : options.port ?? 0;
        let failure;

        for (const address of candidates) {
            const handle = options.path ? binding.pipe() : binding.tcp();

            try {
                handle.bind(address, port ?? 0);
                handle.listen(backlog, guardFromLoop(err => this._onConnection(err)));
                this._adoptHandle(handle);
                failure = undefined;

                break;
            } catch (err) {
                // The handle exists whether or not bind succeeded; an unclosed
                // one would sit in the loop for the life of the process.
                handle.close();
                failure = withEndpoint(err, 'listen', address, port, true);
            }
        }

        if (failure) {
            // Node reports a bind failure through 'error', not by throwing out
            // of listen(): the call is asynchronous in shape even when the
            // failure is immediate.
            process.nextTick(() => this.emit('error', failure));

            return this;
        }

        this.listening = true;
        process.nextTick(() => this.emit('listening'));

        return this;
    }

    _onConnection(err) {
        if (err) {
            this.emit('error', err);

            return;
        }

        const handle = this._handle.accept();

        if (handle === null) {
            return;
        }

        // Over the limit: the connection is accepted and dropped, which is what
        // tells the client, and 'drop' is how the server hears about it.
        if (typeof this.maxConnections === 'number' && this._connections >= this.maxConnections) {
            const local = handle.sockname(false) ?? {};
            const remote = handle.sockname(true) ?? {};

            handle.close(() => {});
            this.emit('drop', {
                localAddress: local.address,
                localPort: local.port,
                localFamily: local.family,
                remoteAddress: remote.address,
                remotePort: remote.port,
                remoteFamily: remote.family
            });

            return;
        }

        const { allowHalfOpen, pauseOnConnect, noDelay, keepAlive, keepAliveInitialDelay, highWaterMark } = this;
        const socket = new Socket({
            handle,
            allowHalfOpen,
            noDelay,
            keepAlive,
            keepAliveInitialDelay: keepAliveInitialDelay * 1000,
            manualStart: pauseOnConnect,
            readableHighWaterMark: highWaterMark,
            writableHighWaterMark: highWaterMark
        });

        if (pauseOnConnect) {
            socket.pause();
        }

        // Counted down again by the socket's own _destroy, so a program that
        // removes its 'close' listeners cannot leave the server waiting.
        this._connections++;
        socket.server = this;
        socket._server = this;

        this.emit('connection', socket);
    }

    address() {
        if (!this._handle) {
            return null;
        }

        return this._handle.sockname(false);
    }

    getConnections(callback) {
        const count = this._connections;

        process.nextTick(() => callback(null, count));

        return this;
    }

    close(callback) {
        // Closing what is not open still emits 'close'; only the caller hears
        // that there was nothing to do.
        if (typeof callback === 'function') {
            this.once('close', this._handle ? callback : () => callback(Object.assign(
                new Error('Server is not running.'), { code: 'ERR_SERVER_NOT_RUNNING' })));
        }

        if (!this._handle) {
            if (this._connections === 0) {
                process.nextTick(() => this.emit('close'));
            }

            return this;
        }

        this.listening = false;

        const handle = this._handle;

        this._handle = null;

        handle.close(guard(() => {
            this._closed = true;
            this._maybeEmitClose();
        }));

        return this;
    }

    // Node emits 'close' once the listening handle is down *and* every accepted
    // connection has gone.
    _maybeEmitClose() {
        if (this._closed && this._connections === 0) {
            this._closed = false;
            this.emit('close');
        }
    }

    _adoptHandle(handle) {
        this._handle = handle;

        if (!this._refed) {
            handle.unref();
        }
    }

    ref() {
        this._refed = true;

        if (this._handle) {
            this._handle.ref();
        }

        return this;
    }

    unref() {
        this._refed = false;

        if (this._handle) {
            this._handle.unref();
        }

        return this;
    }

    [Symbol.for('nodejs.rejection')](err, event, socket) {
        if (event === 'connection') {
            socket.destroy(err);
        } else {
            this.emit('error', err);
        }
    }

    async [Symbol.asyncDispose ?? Symbol.for('Symbol.asyncDispose')]() {
        if (this._handle) {
            await new Promise((resolve, reject) => this.close(err => (err ? reject(err) : resolve())));
        }
    }
});

// --- module surface ----------------------------------------------------------

function createConnection(...args) {
    const normalized = normalizeArgs(args);
    const [options] = normalized;
    const socket = new Socket(options);

    if (options.timeout) {
        socket.setTimeout(options.timeout);
    }

    return socket.connect(normalized);
}

function createServer(options, connectionListener) {
    return new Server(options, connectionListener);
}

module.exports = {
    Socket,
    Stream: Socket,
    Server,
    createConnection,
    connect: createConnection,
    createServer,
    isIP,
    isIPv4,
    isIPv6,
    _normalizeArgs: normalizeArgs
};
