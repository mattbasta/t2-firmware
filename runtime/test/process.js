// process conformance. Run with two extra arguments: `process.js one two`.

let fail = 0;
const eq = (actual, expected, label) => {
    if (String(actual) !== String(expected)) {
        fail++;
        console.log('FAIL', label, '->', actual, '!=', expected);
    }
};

// argv
eq(process.argv.length, 4, 'argv length');
eq(process.argv[0], process.execPath, 'argv[0] is execPath');
eq(process.argv[1].endsWith('/process.js'), true, 'argv[1] is the resolved script');
eq(process.argv[2] + process.argv[3], 'onetwo', 'argv passthrough');

// identity
eq(['linux', 'darwin'].includes(process.platform), true, `platform (${process.platform})`);
eq(typeof process.arch === 'string' && process.arch !== 'unknown', true, `arch (${process.arch})`);
eq(typeof process.pid, 'number', 'pid');
eq(typeof process.env, 'object', 'env');
eq(process.cwd().startsWith('/'), true, 'cwd is absolute');
// Our own semver line, one minor above 8.11.3 — the highest Node the
// openwrt-tessel project ever shipped for this board. Decided in Phase 2; the
// reasoning is at the top of runtime/js/process.js. Pinned here because era
// code feature-detects on it and a drift would be silent.
eq(process.version, 'v8.12.0', 'version is our own line, above the Node ceiling for this board');
eq(process.versions.node, '8.12.0', 'versions.node agrees with process.version');
eq(typeof process.versions.quickjs, 'string', 'versions.quickjs is the real engine version');
eq(typeof process.versions.quickjs, 'string', 'versions.quickjs');
eq(globalThis.global === globalThis, true, 'global');
eq(globalThis.GLOBAL === globalThis, true, 'GLOBAL alias restored');
eq(typeof setImmediate, 'function', 'setImmediate');

// process is a real EventEmitter, which is where setMaxListeners and friends
// come from — era code calls process.setMaxListeners(0) without a second thought
const EventEmitter = require('events');

eq(process instanceof EventEmitter, true, 'process is an EventEmitter');
eq(process.setMaxListeners(20), process, 'setMaxListeners');
eq(typeof process.prependListener, 'function', 'prependListener');
eq(Array.isArray(process.eventNames()), true, 'eventNames');

const probe = () => {};

process.on('t2-probe', probe);
eq(process.listenerCount('t2-probe'), 1, 'listeners register');
process.off('t2-probe', probe);
eq(process.listenerCount('t2-probe'), 0, 'and unregister');

// stdout and stderr are real streams
const { Writable } = require('stream');

eq(process.stdout instanceof Writable, true, 'stdout is a Writable');
eq(process.stderr instanceof Writable, true, 'stderr is a Writable');
eq(process.stdout === process.stdout, true, 'and the same one each time');
eq(process.stderr.fd, 2, 'stderr.fd');
eq(typeof process.stdout.cork, 'function', 'with the stream methods');
eq(process.stdout.write('', () => {}), true, 'write returns true and takes a callback');
eq(process.stdout.destroy(), process.stdout, 'and cannot be destroyed');
eq(process.stdout.writable, true, 'it is still writable afterwards');

// uptime is this process's, not the machine's
eq(process.uptime() >= 0 && process.uptime() < 60, true, 'uptime counts from process start');

// process.env: strings in, Object.prototype behind it
process.env.T2_TEST_VAR = 42;
eq(process.env.T2_TEST_VAR, '42', 'env values are stored as strings');
process.env.T2_TEST_UNDEF = undefined;
eq(process.env.T2_TEST_UNDEF, 'undefined', 'even undefined');
eq(process.env.hasOwnProperty('T2_TEST_VAR'), true, 'env.hasOwnProperty finds a variable');
eq(process.env.hasOwnProperty('T2_TEST_MISSING'), false, 'and not a missing one');
eq('T2_TEST_VAR' in process.env, true, 'in');
eq(Object.keys(process.env).includes('T2_TEST_VAR'), true, 'keys');
eq({ ...process.env }.T2_TEST_VAR, '42', 'spread');
eq(delete process.env.T2_TEST_VAR, true, 'delete');
eq(delete process.env.T2_TEST_UNDEF, true, 'delete');
eq(process.env.T2_TEST_VAR, undefined, 'deleted variables are gone');
eq(String(process.env), '[object Object]', 'env stringifies');

// the prototype chain: process → process.prototype → EventEmitter.prototype
eq(Object.getPrototypeOf(process).constructor.name, 'process', 'process.constructor is named process');
eq(Object.getPrototypeOf(Object.getPrototypeOf(process)), EventEmitter.prototype, 'under it, EventEmitter');

// cpuUsage, config, reallyExit
const cpu = process.cpuUsage();

eq(typeof cpu.user === 'number' && typeof cpu.system === 'number' && cpu.user + cpu.system > 0, true, 'cpuUsage');
eq(process.cpuUsage(cpu).user >= 0, true, 'cpuUsage since an earlier reading');
eq(typeof process.config.variables, 'object', 'config.variables');
eq(typeof process.reallyExit, 'function', 'reallyExit is there to be wrapped');

// The rest are about what a whole process does, so they run in children.
const { spawnSync } = require('child_process');
const child = (code, options) => spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', ...options });

// emitWarning: an event, and a line on stderr
let r = child(`process.on('warning', w => console.log(w.name, w.code, w.message));
    process.emitWarning('careful', 'DeprecationWarning', 'DEP_T2');`);
eq(r.stdout.trim(), 'DeprecationWarning DEP_T2 careful', "emitWarning emits 'warning'");
eq(/^\(node:\d+\) \[DEP_T2\] DeprecationWarning: careful\n/.test(r.stderr), true, 'and prints it in Node\'s format');
r = child("process.noDeprecation = true; require('util').deprecate(() => {}, 'old')();");
eq(r.stderr, '', 'noDeprecation silences util.deprecate');
r = child("require('util').deprecate(() => {}, 'old thing', 'DEP_X')();");
eq(/\[DEP_X\] DeprecationWarning: old thing/.test(r.stderr), true, 'util.deprecate warns through emitWarning');

// exit codes
r = child("process.on('exit', code => { console.log('saw', code); process.exitCode = 7; });");
eq(`${r.stdout.trim()} / ${r.status}`, 'saw 0 / 7', "an 'exit' listener can set the exit code");
r = child("process.on('exit', () => { process.exitCode = 9; }); process.exit(3);");
eq(r.status, 9, 'also after process.exit(code)');
r = child("process.exitCode = 4;");
eq(r.status, 4, 'exitCode alone decides a natural exit');
r = child("const real = process.reallyExit; process.reallyExit = c => { console.log('wrapped', c); real(c); }; process.exit(5);");
eq(`${r.stdout.trim()} / ${r.status}`, 'wrapped 5 / 5', 'exit goes through a wrapped reallyExit');

// uncaught exceptions name where they came from
r = child("process.on('uncaughtException', (e, origin) => console.log(e.message, origin)); throw new Error('boom');");
eq(r.stdout.trim(), 'boom uncaughtException', 'uncaughtException gets an origin');
r = child(`process.on('uncaughtExceptionMonitor', (e, origin) => console.log('monitor', origin));
    Promise.reject(new Error('nope'));`);
eq(`${r.stdout.trim()} / ${r.status}`, 'monitor unhandledRejection / 1', 'the monitor sees it and it is still fatal');

// a program on standard input
r = spawnSync(process.execPath, [], { input: "console.log('from stdin', typeof require, process.argv.length)", encoding: 'utf8' });
eq(r.stdout.trim(), 'from stdin function 1', 'a script piped to stdin runs');
r = spawnSync(process.execPath, ['-', 'a', 'b'], { input: 'console.log(process.argv.slice(1).join())', encoding: 'utf8' });
eq(r.stdout.trim(), '-,a,b', '`node - args` too');

// output written just before exit is not lost, whatever stdout is
r = child("process.stdout.write('x'.repeat(200000));");
eq(r.stdout.length, 200000, 'a large write to a piped stdout arrives whole');

// Stock Node on macOS truncates this one at the pipe's capacity; ours writes
// synchronously, so nothing is pending when exit() is called.
if (process.versions.quickjs) {
    r = child("process.stdout.write('x'.repeat(200000)); process.exit(0);");
    eq(r.stdout.length, 200000, 'and survives an immediate process.exit');
}
r = child("process.stdout.write('a'); process.stderr.write('b'); console.log('c'); process.stdout.write('d\\n', () => console.log('flushed'));");
eq(`${r.stdout} / ${r.stderr}`, 'ac\nd\nflushed\n / b', 'stdout, stderr and console.log interleave in order');

// console is Node's: util.format, and through process.stdout
r = child(`console.log('%s is %d and %j', 'x', 5, { a: 1 }, 'extra');
    console.log(Buffer.from('hi'));
    console.log({ a: 1, b: 'two', c: [1, 2] });
    console.error('to stderr');
    console.info('info'); console.warn('warn');`);
eq(r.stdout, 'x is 5 and {"a":1} extra\n<Buffer 68 69>\n{ a: 1, b: \'two\', c: [ 1, 2 ] }\ninfo\n', 'console.log formats as util.format does');
eq(r.stderr, 'to stderr\nwarn\n', 'console.error and warn go to stderr');
r = child(`const write = process.stdout.write; let seen = '';
    process.stdout.write = chunk => { seen += chunk; return true; };
    console.log('captured');
    process.stdout.write = write;
    console.log(JSON.stringify(seen));`);
eq(r.stdout, '"captured\\n"\n', 'wrapping process.stdout.write captures console.log');
r = child(`const { log } = console; log('unbound');
    console.group('g'); console.log('inner\\nline'); console.groupEnd(); console.log('outer');
    console.count(); console.count(); console.assert(1 === 2, 'math'); console.assert(true, 'quiet');`);
eq(r.stdout, 'unbound\ng\n  inner\n  line\nouter\ndefault: 1\ndefault: 2\n', 'methods are bound; group indents; count counts');
eq(r.stderr, 'Assertion failed: math\n', 'assert only speaks when it fails');
r = child(`const { Console } = require('console'); const { Writable } = require('stream');
    let out = ''; const sink = new Writable({ write(c, e, cb) { out += c; cb(); } });
    const logger = new Console(sink); logger.log('a %s', 'b'); logger.error('c');
    console.log(JSON.stringify(out), require('console') === console, typeof console.Console);`);
eq(r.stdout, '"a b\\nc\\n" true function\n', 'Console writes to the streams it is given');
r = child("console.time('t'); console.timeEnd('t'); console.trace('here %d', 1);");
eq(/^t: \d+(\.\d+)?m?s\n$/.test(r.stdout), true, 'time/timeEnd');
eq(/^Trace: here 1\n\s+at /.test(r.stderr), true, 'trace prints a stack to stderr');
r = child("throw new Error('uncaught one');");
eq(/Error: uncaught one\n\s+at /.test(r.stderr) && r.status === 1, true, 'an uncaught error prints its message and stack');
r = child("const e = new Error('nope'); e.code = 'ECODE'; console.log(e); console.log(require('util').inspect(new TypeError('plain')).split('\\n')[0]);");
eq(/^Error: nope\n(\s+at .*\n)+\s*code: 'ECODE'\n\}\nTypeError: plain\n$/.test(r.stdout), true, 'errors print message, stack, then their properties');
r = child("try { require('fs').readFileSync('/nonexistent/file'); } catch (e) { console.log(/\\(node:fs:\\d+/.test(e.stack)); }");
eq(r.stdout, 'true\n', 'frames inside a core module are named for it');
r = child("try { require('fs').readFileSync('/nonexistent/file'); } catch (e) { console.log(Object.keys(e).join()); }");
eq(r.stdout, 'errno,code,syscall,path\n', 'a system error\'s message is not an enumerable property');

// hrtime
const t0 = process.hrtime();
eq(Array.isArray(t0) && t0.length === 2, true, 'hrtime shape');
const delta = process.hrtime(t0);
eq(delta[0] === 0 && delta[1] >= 0, true, 'hrtime difference');
eq(typeof process.hrtime.bigint(), 'bigint', 'hrtime.bigint');

// stdio, text and binary
process.stdout.write('');
process.stdout.write(Buffer.alloc(0));
eq(typeof process.stdout.isTTY, 'boolean', 'stdout.isTTY');
eq(process.stdout.fd, 1, 'stdout.fd');

// ordering: Node drains nextTick before promise jobs, and both before timers
const order = [];
setTimeout(() => order.push('timeout'), 0);
setImmediate(() => order.push('immediate'));
Promise.resolve().then(() => order.push('promise'));
process.nextTick(() => order.push('tick'));
order.push('sync');

// A script that fires an event is still running, so promise jobs wait for it.
const fired = [];
const target = new EventTarget();
const controller = new AbortController();

target.addEventListener('x', () => {
    fired.push(1);
    Promise.resolve().then(() => fired.push(3));
});
target.addEventListener('x', () => {
    fired.push(2);
    Promise.resolve().then(() => fired.push(4));
});
target.dispatchEvent(new Event('x'));
eq(fired.join(','), '1,2', 'no promise job runs inside dispatchEvent()');

controller.signal.addEventListener('abort', () => {
    Promise.resolve().then(() => fired.push('job'));
});
controller.abort();
fired.push('after abort()');

process.on('exit', code => {
    eq(order.join(','), 'sync,tick,promise,timeout,immediate', 'callback ordering');
    eq(fired.join(','), '1,2,after abort(),3,4,job', 'promise jobs from listeners run after the script that fired the event');
    eq(code, fail === 0 ? 0 : 1, 'exit event receives the code');
    console.log(fail === 0 ? 'PROCESS: all pass' : `PROCESS: ${fail} FAILURES`);
});

process.exitCode = fail === 0 ? 0 : 1;
