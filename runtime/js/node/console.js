'use strict';

// node:console — Node's console, which is a thin thing: format the arguments
// with util.format and write the line to a stream. The global one writes to
// process.stdout and process.stderr, so a program that replaces or wraps
// process.stdout.write sees what console.log prints, as it does in Node.
//
// This replaces the engine's own console as the global. That one formats values
// its own way — a Buffer came out as { '0': 104, '1': 105 } — and wrote straight
// to the descriptor.
//
// Simplified, and listed in runtime/docs/omissions.md: table() prints the value
// as log() would, and nothing is colored.

const util = require('util');

const kOut = Symbol('stdout');
const kErr = Symbol('stderr');
const kIgnoreErrors = Symbol('ignoreErrors');
const kIndent = Symbol('indent');
const kCounts = Symbol('counts');
const kTimers = Symbol('timers');

const noop = () => {};

// A console's stream may be given as a function that returns the stream to
// use right now. The global console's are: see the end of this file.
const current = stream => (typeof stream === 'function' ? stream() : stream);

function write(console, stream, text) {
    const indent = console[kIndent];

    stream = current(stream);

    if (indent) {
        text = indent + text.replace(/\n/g, `\n${indent}`);
    }

    text += '\n';

    if (!console[kIgnoreErrors]) {
        stream.write(text);

        return;
    }

    // A console that cannot write does not take the program down with it: not
    // if write() throws, and not if the stream reports the failure afterwards —
    // which it does as an 'error' event that, with nobody listening, would be
    // an uncaught exception.
    const listens = typeof stream.once === 'function';

    try {
        if (listens) {
            stream.once('error', noop);
        }

        stream.write(text, err => {
            // One already emitted is not coming again; a handler added for it
            // would swallow the next failure instead.
            if (err && !stream._writableState?.errorEmitted && stream.listenerCount('error') === 0) {
                stream.once('error', noop);
            }
        });
    } catch {
        // dropped, as Node drops it
    } finally {
        if (listens) {
            stream.removeListener('error', noop);
        }
    }
}

function elapsed(console, label, method) {
    const started = console[kTimers].get(label);

    if (started === undefined) {
        process.emitWarning(`No such label '${label}' for console.${method}()`);

        return null;
    }

    const [seconds, nanoseconds] = process.hrtime(started);

    return `${label}: ${(seconds * 1e3 + nanoseconds / 1e6).toFixed(3)}ms`;
}

class Console {
    constructor(stdout, stderr, ignoreErrors) {
        // Both new Console(stdout[, stderr]) and new Console({ stdout, stderr }).
        if (stdout !== null && typeof stdout === 'object' && typeof stdout.write !== 'function') {
            ({ stdout, stderr, ignoreErrors } = stdout);
        }

        if (!stdout || (typeof stdout.write !== 'function' && typeof stdout !== 'function')) {
            const err = new TypeError('The "stdout" argument must be a writable stream');

            err.code = 'ERR_CONSOLE_WRITABLE_STREAM';

            throw err;
        }

        this[kOut] = stdout;
        this[kErr] = stderr ?? stdout;
        this[kIgnoreErrors] = ignoreErrors ?? true;
        this[kIndent] = '';
        this[kCounts] = new Map();
        this[kTimers] = new Map();

        // Methods are bound, so `const { log } = console` and passing
        // console.error as a callback both work — and keep their own names,
        // which Function.prototype.bind would have prefixed with "bound".
        for (const name of Object.getOwnPropertyNames(Console.prototype)) {
            if (name !== 'constructor') {
                const method = Console.prototype[name];

                this[name] = { [name]: (...args) => method.apply(this, args) }[name];
            }
        }
    }

    log(...args) {
        write(this, this[kOut], util.format(...args));
    }

    error(...args) {
        write(this, this[kErr], util.format(...args));
    }

    dir(value, options) {
        write(this, this[kOut], util.inspect(value, { customInspect: false, ...options }));
    }

    trace(...args) {
        // The engine's stack is frames only, with no "Error: message" line
        // above them. The first frame is this method.
        const frames = String(new Error().stack).split('\n').slice(1).join('\n').trimEnd();

        this.error(`Trace: ${util.format(...args)}\n${frames}`);
    }

    assert(condition, ...args) {
        if (!condition) {
            args[0] = `Assertion failed${args.length === 0 ? '' : `: ${args[0]}`}`;
            this.warn(...args);
        }
    }

    count(label = 'default') {
        label = String(label);

        const n = (this[kCounts].get(label) ?? 0) + 1;

        this[kCounts].set(label, n);
        this.log(`${label}: ${n}`);
    }

    countReset(label = 'default') {
        this[kCounts].delete(String(label));
    }

    time(label = 'default') {
        label = String(label);

        if (this[kTimers].has(label)) {
            process.emitWarning(`Label '${label}' already exists for console.time()`);

            return;
        }

        this[kTimers].set(label, process.hrtime());
    }

    timeLog(label = 'default', ...args) {
        const line = elapsed(this, String(label), 'timeLog');

        if (line !== null) {
            this.log(line, ...args);
        }
    }

    timeEnd(label = 'default') {
        label = String(label);

        const line = elapsed(this, label, 'timeEnd');

        if (line !== null) {
            this[kTimers].delete(label);
            this.log(line);
        }
    }

    group(...args) {
        if (args.length > 0) {
            this.log(...args);
        }

        this[kIndent] += '  ';
    }

    groupEnd() {
        this[kIndent] = this[kIndent].slice(2);
    }

    clear() {
        const stream = current(this[kOut]);

        if (stream.isTTY) {
            stream.write('\x1b[1;1H\x1b[0J');
        }
    }
}

// The names that are one behavior under two labels.
Object.defineProperties(Console.prototype, Object.fromEntries([
    ['info', 'log'], ['debug', 'log'], ['dirxml', 'log'], ['table', 'log'],
    ['warn', 'error'], ['groupCollapsed', 'group']
].map(([alias, name]) => [alias, {
    value: Console.prototype[name], writable: true, enumerable: false, configurable: true
}])));

// The global console. Its streams are the process's, asked for through the
// bootstrap each time: until something has touched process.stdout that answers
// with a bare writer on the descriptor, so that printing a line does not load
// node:stream, and from then on it is process.stdout itself.
const globalConsole = new Console(__native.stdio('stdout'), __native.stdio('stderr'));

Object.defineProperties(globalConsole, {
    Console: { value: Console, writable: true, enumerable: false, configurable: true },
    _stdout: {
        get: () => process.stdout,
        set(stream) {
            globalConsole[kOut] = stream;
        },
        enumerable: false,
        configurable: true
    },
    _stderr: {
        get: () => process.stderr,
        set(stream) {
            globalConsole[kErr] = stream;
        },
        enumerable: false,
        configurable: true
    }
});

module.exports = globalConsole;
