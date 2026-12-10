// process — Node's global, over txiki's primitives and our natives.
//
// In Node, process is an EventEmitter. node:events is step 4 of Phase 1, so this
// carries a small emitter of its own; when the real one lands, process should
// extend it and this goes away. Nothing here depends on that swap.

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

// What to do when an event's listener count changes. Only process uses it, for
// signals, and only once the natives exist — so it starts as nothing.
let listenersChanged = () => {};
let watchedEvents = () => [];

function makeEmitter(target, notify = false) {
    const changed = event => {
        if (notify) {
            listenersChanged(event);
        }
    };

    const listeners = Object.create(null);

    function on(event, fn) {
        (listeners[event] ??= []).push(fn);

        // The first listener for a signal is what starts watching for it. If
        // that fails — SIGKILL cannot be caught — the listener was never
        // really added, so take it back out before saying so.
        try {
            changed(event);
        } catch (err) {
            off(event, fn);

            throw err;
        }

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
                changed(event);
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

            for (const key of event === undefined ? watchedEvents() : [event]) {
                changed(key);
            }

            return target;
        }
    });

    return { emit, listenerCount };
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

// --- stdio ------------------------------------------------------------------
//
// Not Writable streams yet — those arrive with node:stream in step 5. These
// cover the surface era code actually touches on process.stdout: write(), fd,
// isTTY, and enough of the EventEmitter shape not to throw.

function makeStdioWriter(native, fd) {
    const stream = {
        fd,
        writable: true,
        isTTY: native.isTTY(fd),

        write(chunk, encoding, callback) {
            const cb = typeof encoding === 'function' ? encoding : callback;

            native.writeSync(fd, typeof chunk === 'string' ? chunk : chunk);

            if (typeof cb === 'function') {
                cb();
            }

            return true;
        },

        end(chunk) {
            if (chunk !== undefined && chunk !== null) {
                stream.write(chunk);
            }

            return stream;
        },

        // Writes are synchronous, so there is never anything to flush.
        cork() {},
        uncork() {}
    };

    makeEmitter(stream);

    return stream;
}

// --- the object -------------------------------------------------------------

function handleUncaught(err) {
    if (process.listenerCount('uncaughtException') > 0) {
        process.emit('uncaughtException', err);

        return;
    }

    console.error(err);
    process.exit(1);
}

const process = Object.create(null);

const emitter = makeEmitter(process, true);

let exited = false;

function runExitHandlers(code) {
    if (exited) {
        return;
    }

    exited = true;
    emitter.emit('exit', code);
}

// --- signals ------------------------------------------------------------------
//
// process.on('SIGINT', fn) has to *do* something: until a listener exists the
// signal takes its default action, and from then on it is delivered here
// instead. So the listener count drives a watcher in runtime/src/process.c —
// started with the first listener, stopped with the last, at which point the
// default action is back. That is the whole of Node's behavior, and it is what
// makes graceful shutdown possible.
function installSignals(native) {
    const watchers = new Map();
    const isSignal = name => typeof name === 'string' && name.startsWith('SIG') &&
        typeof native.constants[name] === 'number';

    watchedEvents = () => [...watchers.keys()];

    listenersChanged = event => {
        if (!isSignal(event)) {
            return;
        }

        const count = emitter.listenerCount(event);

        if (count > 0 && !watchers.has(event)) {
            watchers.set(event, native.process.signalWatch(native.constants[event], signum => {
                try {
                    emitter.emit(event, event, signum);
                } catch (err) {
                    handleUncaught(err);
                }

                // Entered from the loop with nothing of the user's on the
                // stack, so ticks and promise jobs can drain here as they do
                // after a timer.
                drainTicks();
                native.runMicrotasks();
            }));
        } else if (count === 0 && watchers.has(event)) {
            watchers.get(event).stop();
            watchers.delete(event);
        }
    };
}

export function createProcess(native, argv) {
    installSignals(native);

    Object.assign(process, {
        // Node's argv is [execPath, scriptPath, ...rest].
        argv,
        // The name this process was started under, before it was resolved to a
        // path — what a parent passed as argv0, which is how a program learns
        // it was invoked through an alias.
        argv0: tjs.args[0] ?? 'node',
        execPath: resolve(tjs.exePath),
        execArgv: [],
        env: tjs.env,
        pid: tjs.pid,
        ppid: tjs.ppid,
        platform: native.platform,
        arch: native.arch,
        title: 'node',
        exitCode: undefined,
        version: NODE_COMPAT_VERSION,
        versions: Object.freeze({ ...VERSIONS, node: NODE_COMPAT_VERSION.slice(1) }),
        release: Object.freeze({ name: 'node' }),

        cwd: () => resolve(tjs.cwd),
        chdir: dir => tjs.chdir(dir),
        uptime: () => resolve(tjs.system.uptime),
        nextTick,

        hrtime,

        exit(code) {
            const status = code ?? process.exitCode ?? 0;

            process.exitCode = status;
            runExitHandlers(status);
            tjs.exit(status);
        },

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

        // Enough of the shape that era code calling these does not crash.
        emitWarning(warning) {
            console.error(`(node) Warning: ${warning}`);
        },
        umask: () => 0,
        memoryUsage: Object.assign(() => {
            const { rss, heapTotal, heapUsed } = native.os.memory();

            return { rss, heapTotal, heapUsed, external: 0, arrayBuffers: 0 };
        }, { rss: () => native.os.memory().rss })
    });

    process.stdout = makeStdioWriter(native, 1);
    process.stderr = makeStdioWriter(native, 2);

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

        handleUncaught(event.reason);
    });

    // Natural termination: txiki fires beforeunload on the global when the loop
    // drains (deps/txiki.js/src/vm.c). It is cancelable, so we must not
    // preventDefault — we only want the notification. tessel-export.js relies on
    // process.on('exit'), so this is part of the device API floor.
    globalThis.addEventListener('beforeunload', () => {
        const code = process.exitCode ?? 0;

        runExitHandlers(code);

        // Node exits with process.exitCode when the loop drains, not just when
        // exit() is called explicitly. Nothing else consults it, so say so here.
        if (code !== 0) {
            tjs.exit(code);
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
