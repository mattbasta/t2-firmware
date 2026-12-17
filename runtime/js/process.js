// process — Node's global, over txiki's primitives and our natives.
//
// In Node, process is an EventEmitter, and here it becomes one: it is built on a
// small emitter of its own, because it has to exist before the module loader
// does, and re-based onto node:events by rebaseProcess() as soon as there is a
// loader to get node:events from — before any user code runs.

const VERSIONS = tjs.engine.versions;

// process.version is what era code feature-detects on, so it is not free to be
// arbitrary. Decided in Phase 2: this runtime starts its own semver line one
// minor above 8.11.3, the highest Node the openwrt-tessel project ever shipped
// for this board. So 8.12.0 is our 0.1.
//
// The reasoning, in three parts. Reporting a modern Node is worse than useless
// — we are not Node, and claiming v26 walks era code into paths this runtime
// cannot serve. Reporting anything *below* 8.11.3 risks being mistaken for a
// genuinely older Node, back when 0.x and io.js were live numbers and library
// version checks were written accordingly. And every number in between would be
// arbitrary. Sitting one minor above the ceiling is the only position that is
// none of those things.
//
// This is our own line from here: the next release is 8.13.0, not whatever Node
// does next.
const NODE_COMPAT_VERSION = 'v8.12.0';

// Some tjs surfaces are plain properties, others accessors or functions;
// resolve either shape rather than guessing.
function resolve(value) {
    return typeof value === 'function' ? value() : value;
}

function makeEmitter(target) {

    const listeners = Object.create(null);

    function on(event, fn) {
        (listeners[event] ??= []).push(fn);

        return target;
    }

    function off(event, fn) {
        const list = listeners[event];

        if (list) {
            // A once() listener is stored wrapped; removing it by the function
            // the caller passed has to find the wrapper.
            const i = list.findIndex(entry => entry === fn || entry.listener === fn);

            if (i !== -1) {
                list.splice(i, 1);
            }
        }

        return target;
    }

    function once(event, fn) {
        const wrapper = (...args) => {
            off(event, wrapper);
            fn(...args);
        };

        wrapper.listener = fn;

        return on(event, wrapper);
    }

    function emit(event, ...args) {
        const list = listeners[event];

        if (!list || list.length === 0) {
            return false;
        }

        // Copy: a listener may remove itself, or others, while we iterate.
        for (const fn of list.slice()) {
            fn(...args);
        }

        return true;
    }

    function listenerCount(event) {
        return listeners[event]?.length ?? 0;
    }

    Object.assign(target, {
        on,
        off,
        once,
        emit,
        addListener: on,
        removeListener: off,
        listeners: event => (listeners[event] ?? []).slice(),
        listenerCount,
        removeAllListeners(event) {
            if (event === undefined) {
                for (const key of Object.keys(listeners)) {
                    delete listeners[key];
                }
            } else {
                delete listeners[event];
            }

            return target;
        }
    });

    return { emit, listenerCount, listeners };
}

// --- process.nextTick -------------------------------------------------------
//
// Node drains the whole nextTick queue before any promise job. We approximate
// with one microtask that drains to completion, including callbacks queued
// during the drain. The deviation: promise jobs queued *before* the first
// nextTick of a turn still run first. Era code does not depend on that ordering;
// note it if something ever does.

const tickQueue = [];
let tickIndex = 0;
let tickScheduled = false;

function drainTicks() {
    tickScheduled = false;

    while (tickIndex < tickQueue.length) {
        const entry = tickQueue[tickIndex++];

        try {
            entry.fn(...entry.args);
        } catch (err) {
            handleUncaught(err);
        }
    }

    // Index-based drain, then reset: shift() would make this quadratic.
    tickQueue.length = 0;
    tickIndex = 0;
}

function nextTick(fn, ...args) {
    if (typeof fn !== 'function') {
        const err = new TypeError('The "callback" argument must be of type function');

        err.code = 'ERR_INVALID_ARG_TYPE';

        throw err;
    }

    tickQueue.push({ fn, args });

    if (!tickScheduled) {
        tickScheduled = true;
        queueMicrotask(drainTicks);
    }
}

// --- the object -------------------------------------------------------------

function handleUncaught(err, origin = 'uncaughtException') {
    // The monitor sees every uncaught error and cannot handle any of them.
    process.emit('uncaughtExceptionMonitor', err, origin);

    if (process.listenerCount('uncaughtException') > 0) {
        process.emit('uncaughtException', err, origin);

        return;
    }

    console.error(err);
    process.exit(1);
}

const process = Object.create(null);

const emitter = makeEmitter(process);

let exited = false;

function runExitHandlers(code) {
    if (exited) {
        return;
    }

    exited = true;
    process._exiting = true;
    process.emit('exit', code);
}

// --- process.env --------------------------------------------------------------
//
// The environment itself is txiki's; this is Node's surface over it. Values are
// always strings — assigning undefined stores "undefined", as it does in Node —
// and a name that is not set falls through to Object.prototype, which is where
// the `process.env.hasOwnProperty('X')` that era code is full of comes from.
function makeEnv(env) {
    const descriptor = value => ({ value, writable: true, enumerable: true, configurable: true });

    return new Proxy({}, {
        get(target, key) {
            const value = typeof key === 'string' ? env[key] : undefined;

            return value !== undefined ? value : Reflect.get(target, key);
        },

        set(target, key, value) {
            if (typeof key === 'symbol' || typeof value === 'symbol') {
                throw new TypeError('Cannot convert a Symbol value to a string');
            }

            env[key] = String(value);

            return true;
        },

        has: (target, key) => typeof key === 'string' && env[key] !== undefined,

        deleteProperty(target, key) {
            if (typeof key === 'string') {
                delete env[key];
            }

            return true;
        },

        ownKeys: () => Object.keys(env),

        getOwnPropertyDescriptor(target, key) {
            const value = typeof key === 'string' ? env[key] : undefined;

            return value === undefined ? undefined : descriptor(value);
        },

        defineProperty(target, key, desc) {
            if (!('value' in desc) || desc.configurable === false || desc.writable === false ||
                desc.enumerable === false) {
                const err = new TypeError("'process.env' only accepts a configurable, writable, " +
                    "and enumerable data descriptor");

                err.code = 'ERR_INVALID_OBJECT_DEFINE_PROPERTY';

                throw err;
            }

            env[key] = String(desc.value);

            return true;
        }
    });
}

// --- warnings -----------------------------------------------------------------

// Node's default 'warning' listener. It is a real listener, so a program that
// adds its own sees the warning as well as, not instead of, this line.
function printWarning(native, warning) {
    if (process.noDeprecation && warning.name === 'DeprecationWarning') {
        return;
    }

    const code = warning.code ? `[${warning.code}] ` : '';
    const detail = warning.detail ? `\n${warning.detail}` : '';

    native.writeSync(2, `(node:${process.pid}) ${code}${warning.name}: ${warning.message}${detail}\n`);
}

// emitWarning(warning[, type[, code]]) and emitWarning(warning, { type, code, detail }).
function emitWarning(warning, type, code) {
    let detail;

    if (type !== null && typeof type === 'object') {
        ({ type, code, detail } = type);
    }

    if (typeof warning === 'string') {
        warning = new Error(warning);
        warning.name = String(type || 'Warning');

        if (typeof code === 'string') {
            warning.code = code;
        }

        if (typeof detail === 'string') {
            warning.detail = detail;
        }
    } else if (!(warning instanceof Error)) {
        const err = new TypeError('The "warning" argument must be of type string or an instance of Error');

        err.code = 'ERR_INVALID_ARG_TYPE';

        throw err;
    }

    if (warning.name === 'DeprecationWarning') {
        if (process.noDeprecation) {
            return;
        }

        if (process.throwDeprecation) {
            nextTick(() => {
                throw warning;
            });

            return;
        }
    }

    nextTick(() => process.emit('warning', warning));
}

// process.uptime() counts from here — this process's start, not the machine's.
const STARTED = performance.now();

// --- becoming an EventEmitter ---------------------------------------------------

// Swaps the bootstrap emitter for node:events, carrying over anything already
// registered. After this process has prependListener, setMaxListeners,
// eventNames and the rest — `process.setMaxListeners(0)` is in a great deal of
// era code — and `process instanceof EventEmitter` is true.
export function rebaseProcess(EventEmitter, native) {
    const carried = emitter.listeners;

    for (const key of ['on', 'off', 'once', 'emit', 'addListener', 'removeListener', 'listeners',
        'listenerCount', 'removeAllListeners']) {
        delete process[key];
    }

    // process → process.prototype → EventEmitter.prototype, as in Node.
    const ctor = { process: function () {} }.process;

    ctor.prototype = Object.create(EventEmitter.prototype, {
        constructor: { value: ctor, writable: true, enumerable: false, configurable: true }
    });

    Object.setPrototypeOf(process, ctor.prototype);
    EventEmitter.call(process);
    process.on('warning', warning => printWarning(native, warning));

    for (const event of Object.keys(carried)) {
        for (const listener of carried[event]) {
            process.on(event, listener);
        }
    }

    installSignals(native);
}

// --- signals ------------------------------------------------------------------
//
// process.on('SIGINT', fn) has to *do* something: until a listener exists the
// signal takes its default action, and from then on it is delivered here
// instead. So listeners drive a watcher in runtime/src/process.c — started with
// a signal's first listener, stopped with its last, at which point the default
// action is back. That is the whole of Node's behavior, and Node wires it the
// same way: off the emitter's own 'newListener' and 'removeListener' events.
function installSignals(native) {
    const watchers = new Map();
    const isSignal = name => typeof name === 'string' && name.startsWith('SIG') &&
        typeof native.constants[name] === 'number';

    // Fires before the listener is added, so a signal that cannot be caught
    // (SIGKILL) throws out of process.on() and the listener never lands.
    process.on('newListener', event => {
        if (!isSignal(event) || watchers.has(event)) {
            return;
        }

        watchers.set(event, native.process.signalWatch(native.constants[event], signum => {
            try {
                process.emit(event, event, signum);
            } catch (err) {
                handleUncaught(err);
            }

            // Entered from the loop with nothing of the user's on the stack, so
            // ticks and promise jobs can drain here as they do after a timer.
            drainTicks();
            native.runMicrotasks();
        }));
    });

    process.on('removeListener', event => {
        if (watchers.has(event) && process.listenerCount(event) === 0) {
            watchers.get(event).stop();
            watchers.delete(event);
        }
    });
}

export function createProcess(native, argv) {

    Object.assign(process, {
        // Node's argv is [execPath, scriptPath, ...rest].
        argv,
        // The name this process was started under, before it was resolved to a
        // path — what a parent passed as argv0, which is how a program learns
        // it was invoked through an alias.
        argv0: tjs.args[0] ?? 'node',
        execPath: resolve(tjs.exePath),
        execArgv: [],
        env: makeEnv(tjs.env),
        pid: tjs.pid,
        ppid: tjs.ppid,
        platform: native.platform,
        arch: native.arch,
        title: 'node',
        exitCode: undefined,
        version: NODE_COMPAT_VERSION,
        versions: Object.freeze({ ...VERSIONS, node: NODE_COMPAT_VERSION.slice(1) }),
        release: Object.freeze({ name: 'node' }),
        // Build configuration, in Node's shape. Nothing was configured with gyp,
        // so it is empty — but code reads process.config.variables unguarded.
        features: Object.freeze({
            inspector: false,
            debug: false,
            uv: true,
            ipv6: true,
            openssl_is_boringssl: false,
            tls_alpn: true,
            tls_sni: true,
            tls_ocsp: false,
            tls: true,
            cached_builtins: true,
            require_module: false,
            typescript: false
        }),
        config: Object.freeze({ target_defaults: Object.freeze({}), variables: Object.freeze({}) }),

        cwd: () => resolve(tjs.cwd),
        chdir: dir => tjs.chdir(dir),
        uptime: () => (performance.now() - STARTED) / 1000,
        nextTick,

        hrtime,

        // An 'exit' listener may still change process.exitCode, so the code is
        // read again after they have run. reallyExit is the last step and is a
        // property because signal-exit, and everything built on it, wraps it.
        exit(code) {
            if (code !== undefined && code !== null) {
                process.exitCode = code;
            }

            runExitHandlers(process.exitCode || 0);
            process.reallyExit(process.exitCode || 0);
        },
        reallyExit: code => tjs.exit(Number(code) || 0),

        getuid: () => native.process.ids().uid,
        getgid: () => native.process.ids().gid,
        geteuid: () => native.process.ids().euid,
        getegid: () => native.process.ids().egid,

        // kill(pid, signal): signal 0 only asks whether the process exists.
        kill(pid, signal = 'SIGTERM') {
            const signum = typeof signal === 'number' ? signal : native.constants[signal];

            if (typeof pid !== 'number' || typeof signum !== 'number') {
                const err = new TypeError(typeof pid !== 'number'
                    ? 'The "pid" argument must be of type number'
                    : `Unknown signal: ${signal}`);

                err.code = typeof pid !== 'number' ? 'ERR_INVALID_ARG_TYPE' : 'ERR_UNKNOWN_SIGNAL';

                throw err;
            }

            const result = native.process.kill(pid, signum);

            if (result !== 0) {
                const name = Object.keys(native.constants).find(k => k.startsWith('E') && native.constants[k] === -result) ?? 'EINVAL';
                const err = new Error(`kill ${name}`);

                err.errno = result;
                err.code = name;
                err.syscall = 'kill';

                throw err;
            }

            return true;
        },

        emitWarning,

        // CPU time this process has used, in microseconds; given an earlier
        // reading, the time used since.
        cpuUsage(previous) {
            const { user, system } = native.process.rusage();

            return previous
                ? { user: user - previous.user, system: system - previous.system }
                : { user, system };
        },

        // Enough of the shape that era code calling this does not crash.
        umask: () => 0,
        memoryUsage: Object.assign(() => {
            const { rss, heapTotal, heapUsed } = native.os.memory();

            return { rss, heapTotal, heapUsed, external: 0, arrayBuffers: 0 };
        }, { rss: () => native.os.memory().rss })
    });

    // An unhandled rejection is an uncaught exception, as it has been on Node
    // since v15 — unless something listens for 'unhandledRejection', in which
    // case it is theirs. Left to txiki, the loop drained first and 'exit'
    // handlers were told the code was 0 before the process went on to exit 1.
    globalThis.addEventListener('unhandledrejection', event => {
        event.preventDefault();

        if (process.listenerCount('unhandledRejection') > 0) {
            process.emit('unhandledRejection', event.reason, event.promise);

            return;
        }

        handleUncaught(event.reason, 'unhandledRejection');
    });

    // Natural termination: txiki fires beforeunload on the global when the loop
    // drains (deps/txiki.js/src/vm.c). It is cancelable, so we must not
    // preventDefault — we only want the notification. tessel-export.js relies on
    // process.on('exit'), so this is part of the device API floor.
    globalThis.addEventListener('beforeunload', () => {
        runExitHandlers(process.exitCode || 0);

        // Node exits with process.exitCode when the loop drains, not just when
        // exit() is called explicitly — and reads it after the 'exit' listeners,
        // which may have set it. Nothing else consults it, so say so here.
        if (process.exitCode) {
            process.reallyExit(process.exitCode);
        }
    });

    return process;
}

function hrtime(previous) {
    const ms = performance.now();
    let seconds = Math.floor(ms / 1000);
    let nanoseconds = Math.floor((ms - seconds * 1000) * 1e6);

    if (previous) {
        seconds -= previous[0];
        nanoseconds -= previous[1];

        if (nanoseconds < 0) {
            seconds -= 1;
            nanoseconds += 1e9;
        }
    }

    return [seconds, nanoseconds];
}

hrtime.bigint = () => BigInt(Math.round(performance.now() * 1e6));

export { process, handleUncaught, drainTicks };
