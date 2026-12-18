// Tessel 2 runtime — JS bootstrap.
//
// This is the program the runtime starts in, in place of txiki's CLI bundle;
// runtime/src/main.c hands it to TJS_Run through the entrypoint override the
// fork adds. It installs the Node globals and runs the command line. The
// CommonJS loader and the core modules arrive in the steps after this one —
// see runtime/docs/phase1-plan.md §4.

import nodePath from 'tjs:path';

import { Buffer, SlowBuffer, kMaxLength } from './buffer.js';
import { Module, coreModuleNames, defineCore, defineCoreAlias, defineLazyCore, definePending, globalPaths, makeRequire, runMain, setNative } from './module.js';
import { installPins } from './pins.js';
import { createProcess, drainTicks, handleUncaught, rebaseProcess } from './process.js';
import { afterCallback, installTimers } from './timers.js';

const native = globalThis.__t2native;

function resolveValue(value) {
    return typeof value === 'function' ? value() : value;
}

// Bootstrap-only. User code must never reach the raw primitives.
delete globalThis.__t2native;

const VERSION = '0.1.0-dev';

const HELP = `Usage: node [options] [script.js] [arguments]

Options:
  -                     read the script from standard input (the default
                        when none is named and input is not a terminal)
  -e, --eval SCRIPT     evaluate SCRIPT
  -p, --print SCRIPT    evaluate SCRIPT and print the result
  -v, --version         print version information
  -h, --help            print this message
  --no-insecure-http-parser
                        refuse HTTP that is malformed but understandable
  --max-http-header-size=BYTES
                        default 16384
  --pending-deprecation warn about what Node means to deprecate
`;

// Core modules that exist today. Everything else the era expects is registered
// below as pending, so `require('fs')` says when it is coming rather than
// claiming the module does not exist.
function registerCoreModules() {
    defineCore('path', nodePath);
    defineCore('buffer', { Buffer, SlowBuffer, kMaxLength, constants: { MAX_LENGTH: kMaxLength } });
    defineCore('module', Module);
    defineCore('process', process);
    defineCore('timers', nodeTimers);

    // Everything under runtime/js/node/ is available by name, but stays as
    // undeserialized bytecode until required.
    for (const name of native.coreModuleNames()) {
        defineLazyCore(name);
    }

    // Node's core subpath modules. These are real entry points that era and
    // modern code both import directly, and resolving them through the parent
    // keeps them lazy: require('fs/promises') costs what require('fs') costs.
    defineCoreAlias('fs/promises', { module: 'fs', property: 'promises' });
    defineCoreAlias('path/posix', { module: 'path', property: 'posix' });
    defineCoreAlias('path/win32', { module: 'path', property: 'win32' });
    defineCoreAlias('assert/strict', { module: 'assert', property: 'strict' });
    defineCoreAlias('util/types', { module: 'util', property: 'types' });
    defineCoreAlias('timers/promises', { module: 'timers_promises' });

    Module.builtinModules = coreModuleNames();

    const implemented = new Set(Module.builtinModules);

    const pending = [
        { phase: 'Phase 1', doc: 'runtime/docs/phase1-plan.md',
            names: ['events', 'util', 'assert', 'querystring', 'string_decoder', 'url', 'stream'] },
        { phase: 'Phase 2', doc: 'runtime/docs/phase2-plan.md',
            names: ['fs', 'net', 'child_process', 'os', 'tty', 'dns', 'constants'] },
        { phase: 'Phase 3', doc: 'runtime/docs/phase3-plan.md',
            names: ['dgram'] }
    ];

    for (const { phase, doc, names } of pending) {
        for (const name of names) {
            if (implemented.has(name)) {
                continue;
            }

            definePending(
                name,
                `Cannot find module '${name}': it is a core module this runtime has not ` +
                `implemented yet — planned for ${phase}. See ${doc}.`
            );
        }
    }
}

// Omissions are stubs, not absences. A library that reaches for something this
// runtime does not implement should be told what it hit and where it is written
// down — "fs.watch is not a function" sends the reader looking for a typo.
//
// The throw is the signal; the one-time log exists because code that swallows
// the error would otherwise leave no trace at all. Once per name, not per call,
// so a retry loop cannot turn it into a flood.
const reportedOmissions = new Set();

function omitted(subject, reason) {
    return function () {
        const err = new Error(
            `${subject} is not implemented by this runtime` +
            (reason ? `: ${reason}` : '') +
            '. See runtime/docs/omissions.md.'
        );

        err.code = 'ERR_NOT_IMPLEMENTED';

        if (!reportedOmissions.has(subject)) {
            reportedOmissions.add(subject);
            console.error(err.stack);
        }

        throw err;
    };
}

let nodeTimers;

function installGlobals() {
    Object.defineProperty(globalThis, 'Buffer', {
        value: Buffer,
        writable: true,
        enumerable: false,
        configurable: true
    });
    Object.defineProperty(globalThis, 'SlowBuffer', {
        value: SlowBuffer,
        writable: true,
        enumerable: false,
        configurable: true
    });

    // Node's timers, replacing txiki's: those return numbers and cannot be
    // unref'd, and setImmediate did not exist at all. See runtime/js/timers.js.
    nodeTimers = installTimers(native, handleUncaught, drainTicks);

    // `global` is current Node and used everywhere; GLOBAL and root were removed
    // in Node 12 and era code still reaches for them.
    globalThis.global = globalThis;
    globalThis.GLOBAL = globalThis;
    globalThis.root = globalThis;
}

function runScript(scriptPath, scriptArgs) {
    // Node's argv for a script run: [execPath, resolvedScript, ...scriptArgs].
    const filename = native.realpathSync(scriptPath);

    process.argv = [process.execPath, filename, ...scriptArgs];

    return runMain(filename, main => {
        process.mainModule = main;
    });
}

let process;

function installProcess(argv) {
    process = createProcess(native, argv);

    Object.defineProperty(globalThis, 'process', {
        value: process,
        writable: true,
        enumerable: false,
        configurable: true
    });

    return process;
}

// Core modules, for the bootstrap's own use.
function internalRequire(name) {
    internalRequire.from ??= makeRequire(new Module('[internal]', null));

    return internalRequire.from(name);
}

// process.stdout and process.stderr as real Writable streams — built on first
// use, because node:stream is the largest module in the standard library and
// measured on the board it costs 26 ms and about 300 kB. A blinky that never
// mentions process.stdout does not pay: until something asks for the stream,
// console.log writes to the descriptor directly (see stdio() below).
//
// Writes are synchronous for every kind of destination, which is Node's
// behavior on Linux and the reason output is not lost when a program exits
// right after writing.
const STDIO_FDS = { stdout: 1, stderr: 2 };
const stdioGetters = {};
const stdioStreams = {};

// What the global console writes to, asked each time it writes. Once
// process.stdout exists — because a program asked for it, or replaced it — the
// answer is whatever is there now, so wrapping process.stdout.write captures
// console.log as it does in Node. Before that there is nothing to wrap, and the
// answer is a bare writer on the descriptor.
function stdio(name) {
    const fd = STDIO_FDS[name];
    const direct = {
        get isTTY() {
            return native.isTTY(fd);
        },

        write(text) {
            try {
                native.writeSync(fd, text);
            } catch {
                // What a failed write means is the stream's business: the first
                // is swallowed and the next is an uncaught 'error', which is
                // what stops `node forever.js | head`. So it takes over here,
                // beginning with this line.
                const stream = process[name];
                const ignore = () => {};

                stream.once('error', ignore);
                stream.write(text, err => {
                    if (!err) {
                        stream.removeListener('error', ignore);
                    }
                });
            }
        }
    };

    return () => {
        const untouched = stdioStreams[name] === undefined &&
            Object.getOwnPropertyDescriptor(process, name)?.get === stdioGetters[name];

        return untouched ? direct : process[name];
    };
}

// The global console is node:console, loaded the first time it is used.
function defineConsole() {
    const define = value => Object.defineProperty(globalThis, 'console', {
        value, writable: true, configurable: true, enumerable: false
    });

    Object.defineProperty(globalThis, 'console', {
        configurable: true,
        enumerable: false,
        get() {
            const value = internalRequire('console');

            define(value);

            return value;
        },
        set: define
    });
}

function defineStdout(name, fd) {
    let stream;

    Object.defineProperty(process, name, {
        configurable: true,
        enumerable: true,
        get: stdioGetters[name] = () => {
            if (stream) {
                return stream;
            }

            const { Writable } = internalRequire('stream');

            stream = new Writable({
                decodeStrings: false,
                write(chunk, encoding, callback) {
                    try {
                        native.writeSync(fd, typeof chunk === 'string' && encoding !== 'utf8' && encoding !== 'utf-8' &&
                            Buffer.isEncoding(encoding) ? Buffer.from(chunk, encoding) : chunk);
                        callback();
                    } catch (err) {
                        callback(err);
                    }
                }
            });

            stream.fd = fd;
            stream._isStdio = true;
            stream.isTTY = native.isTTY(fd);

            // The process's own output cannot be closed out from under it, so
            // destroying it is undone as soon as it is done — Node's
            // dummyDestroy. destroy() itself has to stay: it is what emits
            // 'error' when a write fails, and 'close' for whoever is waiting.
            stream.destroySoon = stream.destroy;
            stream._destroy = function (err, callback) {
                callback(err);
                this._undestroy();
            };

            if (stream.isTTY) {
                const tty = internalRequire('tty');
                const refresh = () => {
                    const size = native.ttySize(fd);

                    if (size && (size[0] !== stream.columns || size[1] !== stream.rows)) {
                        [stream.columns, stream.rows] = size;

                        return true;
                    }

                    return false;
                };

                refresh();
                stream.getWindowSize = () => [stream.columns, stream.rows];

                // The terminal conveniences are tty.WriteStream's, borrowed:
                // they only ever call this.write.
                for (const method of ['getColorDepth', 'hasColors', 'cursorTo', 'moveCursor', 'clearLine', 'clearScreenDown']) {
                    stream[method] = tty.WriteStream.prototype[method];
                }

                process.on('SIGWINCH', () => {
                    if (refresh()) {
                        stream.emit('resize');
                    }
                });
            }

            stdioStreams[name] = stream;

            return stream;
        }
    });
}

// process.stdin, built the first time something asks for it: most programs on
// this board never do, and it needs node:net or node:fs to exist.
//
// It does not start reading until it is consumed, and stops again when paused.
// That is what lets a program glance at process.stdin and still exit — a handle
// that is not reading does not hold the loop open.
function defineStdin() {
    let stdin;

    Object.defineProperty(process, 'stdin', {
        configurable: true,
        enumerable: true,
        get() {
            if (stdin) {
                return stdin;
            }

            const kind = native.net.guess(0);

            if (kind === 'pipe' || kind === 'tcp') {
                const net = internalRequire('net');

                stdin = new net.Socket({ fd: 0, writable: false, manualStart: true });
                stdin.on('pause', () => stdin._stopReading());
            } else if (kind === 'tty') {
                const tty = internalRequire('tty');

                stdin = new tty.ReadStream(0);
                stdin.on('pause', () => stdin._stopReading());
            } else {
                const fs = internalRequire('fs');

                stdin = fs.createReadStream(null, { fd: 0, autoClose: false });
            }

            stdin.fd = 0;
            stdin.isTTY = kind === 'tty';

            return stdin;
        }
    });
}

// Node gives -e/-p a `require` resolved against the working directory. These go
// on the global rather than through the CommonJS wrapper on purpose: a wrapper
// function's body has no completion value, and the completion value is the
// entire point of -p.
function evalWithRequire(code, name = '[eval]') {
    const dir = process.cwd();
    const filename = nodePath.join(dir, name);
    const module = new Module(filename, null);

    module.filename = filename;
    module.path = dir;

    globalThis.require = makeRequire(module);
    globalThis.module = module;
    globalThis.exports = module.exports;
    globalThis.__filename = filename;
    globalThis.__dirname = dir;

    // And every core module is a global there, loaded when it is first named, so
    // `node -p 'os.arch()'` works.
    for (const id of Module.builtinModules) {
        if (!/^[a-z][a-z0-9_]*$/.test(id) || id in globalThis) {
            continue;
        }

        const define = value => Object.defineProperty(globalThis, id, {
            value, writable: true, configurable: true, enumerable: false
        });

        Object.defineProperty(globalThis, id, {
            configurable: true,
            enumerable: false,
            get() {
                define(internalRequire(id));

                return globalThis[id];
            },
            set: define
        });
    }

    return native.evalScript(code, name);
}

// Node options given on the command line, by name; see internal/options.js.
const cliOptions = {};

function main() {
    const args = tjs.args.slice(1);

    installPins(native.isPinned);
    installGlobals();
    installProcess([resolveValue(tjs.exePath), ...args]);

    // An allowlist, not the raw __t2native: this object is also what core
    // modules receive as their sixth wrapper argument (runtime/js/module.js),
    // so anything added here becomes reachable from node:fs and its successors.
    setNative({
        evalScript: native.evalScript,
        readFileSync: native.readFileSync,
        realpathSync: native.realpathSync,
        pathKind: native.pathKind,
        loadCoreModule: native.loadCoreModule,
        fs: native.fs,
        net: native.net,
        process: native.process,
        os: native.os,
        http: native.http,
        tls: native.tls,
        crypto: native.crypto,
        zlib: native.zlib,
        constants: native.constants,
        handleUncaught,
        omitted,
        afterCallback,
        cliOptions,
        stdio,
        cwd: () => process.cwd()
    });
    registerCoreModules();

    // From here there is a loader, so process can stop being the bootstrap's
    // stand-in. Measured on the board: 3 ms and 76 kB, paid by every program —
    // cheap for `process.setMaxListeners` and friends actually existing.
    rebaseProcess(internalRequire('events'), native);
    Module.globalPaths = globalPaths();

    defineStdin();
    defineStdout('stdout', 1);
    defineStdout('stderr', 2);
    defineConsole();

    // The few of Node's own options that mean something here. Everything else is
    // refused below rather than ignored.
    while (args.length > 0) {
        const [option, value] = args[0].split('=');

        if (option === '--insecure-http-parser' || option === '--no-insecure-http-parser') {
            cliOptions['--insecure-http-parser'] = !option.startsWith('--no-');
        } else if (option === '--max-http-header-size' && /^\d+$/.test(value)) {
            cliOptions[option] = Number(value);
        } else if (option === '--pending-deprecation' && value === undefined) {
            cliOptions[option] = true;
        } else if (/^--tls-(min-v1\.[0-3]|max-v1\.[23])$/.test(option) && value === undefined) {
            cliOptions[option] = true;
        } else if (option === '--tls-cipher-list' && value) {
            cliOptions[option] = value;
        } else {
            break;
        }

        process.execArgv.push(args.shift());
    }

    if (cliOptions['--tls-min-v1.3'] && cliOptions['--tls-max-v1.2']) {
        console.error(`${process.argv[0]}: either --tls-min-v1.3 or --tls-max-v1.2 can be used, not both`);
        process.exit(9);
    }

    if (args.length === 0 || args[0] === '-') {
        // `echo script | node`, and `node - args`: the program is on standard
        // input. On a terminal Node would start the REPL; that is Phase 4, and
        // until then it is a usage error.
        if (args.length === 0 && native.isTTY(0)) {
            console.error(HELP);
            process.exit(1);

            return;
        }

        process.argv = [process.execPath, ...args];
        evalWithRequire(internalRequire('fs').readFileSync(0, 'utf8'), '[stdin]');

        return;
    }

    const arg = args[0];

    switch (arg) {
        case '-v':
        case '--version':
            // Exactly process.version and nothing else: scripts parse this line.
            // What it is built from is in process.versions.
            console.log(process.version);

            return;

        case '-h':
        case '--help':
            console.log(HELP);

            return;

        case '-e':
        case '--eval':
        case '-p':
        case '--print':
        case '-pe': {
            if (args.length < 2) {
                console.error(`node: ${arg} requires an argument`);
                process.exit(1);

                return;
            }

            // Node's argv for an eval: the binary, then whatever followed the
            // script text — not the flag and the script themselves.
            process.argv = [process.execPath, ...args.slice(2)];

            const result = evalWithRequire(args[1]);

            if (arg !== '-e' && arg !== '--eval') {
                console.log(result);
            }

            return;
        }

        default:
            if (arg.startsWith('-') && arg !== '--') {
                console.error(`node: bad option: ${arg}`);
                process.exit(1);

                return;
            }

            if (arg === '--') {
                runScript(args[1], args.slice(2));
            } else {
                runScript(arg, args.slice(1));
            }
    }
}

try {
    main();

    // Node drains microtasks when the main script returns, before the first
    // timer; libuv would run an already-due timer first. Ticks go before promise
    // jobs because Node's nextTick queue always does, whatever order they were
    // registered in.
    drainTicks();
    native.runMicrotasks();
} catch (err) {
    handleUncaught(err);
}
