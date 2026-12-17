// Timers — Node's Timeout and Immediate objects over runtime/src/timers.c.
//
// txiki's setTimeout returns a number. Node's returns an object, and the object
// is the API: `setTimeout(fn, ms).unref()` is how a library keeps a watchdog
// without holding the process open, and it is everywhere in era code. These are
// in the kernel rather than a lazy module because they are globals.

const kPromisify = Symbol.for('nodejs.util.promisify.custom');

// Node clamps anything it cannot use as a delay to 1 ms, including 0.
const TIMEOUT_MAX = 2 ** 31 - 1;

let native;
let onUncaught;
let drainTicks;

// Active timers by id, so clearTimeout(Number(timer)) works: Node's Timeout
// converts to a numeric id for code that stores handles as object keys.
const active = new Map();
let nextId = 1;

function invalidCallback(callback) {
    const err = new TypeError(
        `The "callback" argument must be of type function. Received ${callback === null ? 'null' : typeof callback}`
    );

    err.code = 'ERR_INVALID_ARG_TYPE';

    return err;
}

// Node drains nextTick and then promise jobs after every timer and immediate,
// not once per loop turn — two timers due together still see each other's
// microtasks in between, ticks first.
//
// Safe here and only here: these callbacks are always entered from the loop
// with nothing of the user's on the stack. An I/O callback can fire
// synchronously inside user code (a socket write that completes inline), and
// draining there would run promise jobs in the middle of a function that has
// not returned — so fs leaves this to the loop, and net does it only for the
// callbacks that cannot be inline: data arriving, and connections.
function afterCallback() {
    drainTicks();
    native.runMicrotasks();
}

class Timeout {
    constructor(callback, delay, args, repeat) {
        delay *= 1;

        if (!(delay >= 1 && delay <= TIMEOUT_MAX)) {
            delay = 1;
        }

        this._idleTimeout = delay;
        this._onTimeout = callback;
        this._timerArgs = args;
        this._repeat = repeat ? delay : null;
        this._destroyed = false;
        this._cleared = false;
        this._id = nextId++;
        this._handle = native.timer(() => this._fire());

        active.set(this._id, this);
        this._handle.start(delay, repeat ? delay : 0);
    }

    _fire() {
        if (this._repeat === null) {
            this._destroyed = true;
            active.delete(this._id);
        }

        try {
            this._onTimeout(...this._timerArgs);
        } catch (err) {
            onUncaught(err);
        }

        afterCallback();
    }

    ref() {
        this._handle.ref();

        return this;
    }

    unref() {
        this._handle.unref();

        return this;
    }

    hasRef() {
        return this._handle.hasRef();
    }

    // Restart the countdown without allocating a new timer. One that has fired
    // can be started again; one that was cleared stays cleared.
    refresh() {
        if (!this._cleared) {
            this._destroyed = false;
            active.set(this._id, this);
            this._handle.start(this._idleTimeout, this._repeat ?? 0);
        }

        return this;
    }

    close() {
        this._cleared = true;

        if (!this._destroyed) {
            this._destroyed = true;
            active.delete(this._id);
            this._handle.stop();
        }

        return this;
    }

    [Symbol.toPrimitive]() {
        return this._id;
    }
}

function setTimeout(callback, delay, ...args) {
    if (typeof callback !== 'function') {
        throw invalidCallback(callback);
    }

    return new Timeout(callback, delay, args, false);
}

function setInterval(callback, delay, ...args) {
    if (typeof callback !== 'function') {
        throw invalidCallback(callback);
    }

    return new Timeout(callback, delay, args, true);
}

function clearTimeout(timer) {
    if (timer instanceof Timeout) {
        timer.close();
    } else if (typeof timer === 'number' || typeof timer === 'string') {
        active.get(Number(timer))?.close();
    }
}

// --- immediates ---------------------------------------------------------------
//
// Run from libuv's check phase, after poll, in the loop turn they were queued
// in — where Node runs them. Immediates queued *by* an immediate wait for the
// next turn, which is why the queue is swapped rather than walked in place.

let immediateQueue = [];
let immediateRefs = 0;

function syncImmediateHandle() {
    native.immediateRun(immediateQueue.length > 0, immediateRefs > 0);
}

class Immediate {
    constructor(callback, args) {
        this._onImmediate = callback;
        this._argv = args;
        this._destroyed = false;
        this._ref = true;

        immediateRefs++;
        immediateQueue.push(this);
        syncImmediateHandle();
    }

    ref() {
        if (!this._ref && !this._destroyed) {
            this._ref = true;
            immediateRefs++;
            syncImmediateHandle();
        }

        return this;
    }

    unref() {
        if (this._ref && !this._destroyed) {
            this._ref = false;
            immediateRefs--;
            syncImmediateHandle();
        }

        return this;
    }

    hasRef() {
        return this._ref;
    }
}

function processImmediates() {
    // An I/O callback leaves its ticks and promise jobs to the loop, and this is
    // the next thing the loop does. They go first: after reading from a socket,
    // process.nextTick() runs before setImmediate(), always.
    afterCallback();

    const batch = immediateQueue;

    immediateQueue = [];

    for (const immediate of batch) {
        if (immediate._destroyed) {
            continue;
        }

        immediate._destroyed = true;

        if (immediate._ref) {
            immediateRefs--;
        }

        try {
            immediate._onImmediate(...immediate._argv);
        } catch (err) {
            onUncaught(err);
        }

        afterCallback();
    }

    syncImmediateHandle();
}

function setImmediate(callback, ...args) {
    if (typeof callback !== 'function') {
        throw invalidCallback(callback);
    }

    return new Immediate(callback, args);
}

function clearImmediate(immediate) {
    if (!(immediate instanceof Immediate) || immediate._destroyed) {
        return;
    }

    immediate._destroyed = true;

    if (immediate._ref) {
        immediateRefs--;
    }

    // Left in the queue and skipped: removing it would be a linear scan for
    // something the next check phase discards for free.
    syncImmediateHandle();
}

// util.promisify(setTimeout) is a documented Node idiom with its own shape.
setTimeout[kPromisify] = (delay, value) => new Promise(resolve => setTimeout(resolve, delay, value));
setImmediate[kPromisify] = value => new Promise(resolve => setImmediate(resolve, value));

export { afterCallback };

export function installTimers(nativeApi, handleUncaught, drainTickQueue) {
    native = nativeApi;
    onUncaught = handleUncaught;
    drainTicks = drainTickQueue;

    native.immediateInit(processImmediates);

    const timers = { setTimeout, clearTimeout, setInterval, clearInterval: clearTimeout, setImmediate, clearImmediate };

    for (const [name, value] of Object.entries(timers)) {
        Object.defineProperty(globalThis, name, { value, writable: true, enumerable: true, configurable: true });
    }

    return timers;
}
