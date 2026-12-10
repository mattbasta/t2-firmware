// node:os, node:dns and node:tty.
//
// Differential: every assertion must hold on stock Node as well.
//
//   runtime/test/run.sh <node>     # this runtime
//   node runtime/test/os.js        # the reference

'use strict';

const os = require('os');
const dns = require('dns');
const tty = require('tty');
const fs = require('fs');
const cp = require('child_process');

let fail = 0;
const eq = (actual, expected, label) => {
    if (String(actual) !== String(expected)) {
        fail++;
        console.log('FAIL', label, '->', actual, '!=', expected);
    }
};

const throwsCode = (fn, code, label) => {
    try {
        fn();
        fail++;
        console.log('FAIL', label, '-> did not throw');
    } catch (err) {
        eq(err.code, code, label);
    }
};

const sh = command => cp.execSync(command, { encoding: 'utf8', stdio: 'pipe' }).trim();

// Under user-mode emulation two things here stop being true, and neither is
// about the runtime: a child `uname` is a *host* binary and reports the host's
// machine, and QEMU does not present the guest's /proc memory figures. The run
// has to say it is emulated (CI's QEMU step sets this); on real hardware and on
// the reference these assertions stand.
const emulated = process.env.T2_TEST_EMULATED === '1';

// --- identity: checked against what the system itself says -------------------

eq(os.EOL, '\n', 'EOL');
eq(os.devNull, '/dev/null', 'devNull');
eq(os.platform(), process.platform, 'platform() is process.platform');
eq(os.arch(), process.arch, 'arch() is process.arch');
eq(os.type(), sh('uname -s'), 'type() agrees with uname -s');
eq(os.release(), sh('uname -r'), 'release() agrees with uname -r');
if (!emulated) {
    eq(os.machine(), sh('uname -m'), 'machine() agrees with uname -m');
}

eq(os.hostname(), sh('uname -n'), 'hostname() agrees with uname -n');
eq(typeof os.version(), 'string', 'version()');
eq(['LE', 'BE'].includes(os.endianness()), true, 'endianness()');
eq(`${os.hostname}`, os.hostname(), 'os.hostname coerces to its value');

eq(os.homedir(), process.env.HOME, 'homedir() is $HOME');
eq(os.tmpdir().endsWith('/'), false, 'tmpdir() has no trailing slash');
eq(fs.statSync(os.tmpdir()).isDirectory(), true, 'tmpdir() exists');

// --- measurements ----------------------------------------------------------------

eq(os.totalmem() > 1024 * 1024, true, 'totalmem() is plausible');
eq(os.freemem() > 0 && os.freemem() <= os.totalmem(), true, 'freemem() is within totalmem()');
eq(os.uptime() > 0, true, 'uptime()');
eq(os.loadavg().length, 3, 'loadavg() has three entries');
eq(os.loadavg().every(n => typeof n === 'number'), true, 'all numbers');
eq(os.availableParallelism() >= 1, true, 'availableParallelism()');

const cpus = os.cpus();

eq(Array.isArray(cpus) && cpus.length >= 1, true, 'cpus() lists at least one');
eq(typeof cpus[0].model, 'string', 'cpu.model');
eq(typeof cpus[0].speed, 'number', 'cpu.speed');
eq(Object.keys(cpus[0].times).sort().join(), 'idle,irq,nice,sys,user', 'cpu.times');

const mem = process.memoryUsage();

if (!emulated) {
    eq(mem.rss > 1024 * 1024, true, `process.memoryUsage().rss is real (${mem.rss})`);
    eq(process.memoryUsage.rss() > 0, true, 'process.memoryUsage.rss()');
}

eq(mem.heapUsed > 0 && mem.heapUsed <= mem.heapTotal, true, 'heapUsed is within heapTotal');

// --- network interfaces --------------------------------------------------------------

const interfaces = os.networkInterfaces();
const loopback = Object.values(interfaces).flat().find(a => a.internal && a.family === 'IPv4');

eq(typeof loopback, 'object', 'there is a loopback interface');
eq(loopback.address, '127.0.0.1', 'at 127.0.0.1');
eq(loopback.netmask, '255.0.0.0', 'with its netmask');
eq(loopback.cidr, '127.0.0.1/8', 'and the cidr computed from it');
eq(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(loopback.mac), true, 'mac is formatted');

// --- user ---------------------------------------------------------------------------

const user = os.userInfo();

eq(user.uid, process.getuid(), 'userInfo().uid is process.getuid()');
eq(user.gid, process.getgid(), 'userInfo().gid');
eq(typeof user.username, 'string', 'userInfo().username');
eq(Buffer.isBuffer(os.userInfo({ encoding: 'buffer' }).username), true, "encoding: 'buffer'");

// --- priority ---------------------------------------------------------------------------

eq(typeof os.getPriority(), 'number', 'getPriority()');
eq(os.getPriority(process.pid), os.getPriority(), 'getPriority(pid) for ourselves');
throwsCode(() => os.getPriority('me'), 'ERR_INVALID_ARG_TYPE', 'getPriority rejects a string');
throwsCode(() => os.setPriority(0, 99), 'ERR_OUT_OF_RANGE', 'setPriority rejects an out-of-range value');
os.setPriority(os.getPriority());

// --- constants -------------------------------------------------------------------------

eq(os.constants.signals.SIGTERM, 15, 'constants.signals.SIGTERM');
eq(os.constants.signals.SIGKILL, 9, 'constants.signals.SIGKILL');
eq(os.constants.errno.ENOENT, 2, 'constants.errno.ENOENT');
eq(typeof os.constants.errno.EADDRINUSE, 'number', 'constants.errno.EADDRINUSE');
eq(os.constants.priority.PRIORITY_LOW, 19, 'constants.priority.PRIORITY_LOW');
eq(os.constants.priority.PRIORITY_HIGHEST, -20, 'constants.priority.PRIORITY_HIGHEST');
eq(typeof os.constants.dlopen.RTLD_LAZY, 'number', 'constants.dlopen');
eq(Object.isFrozen(os.constants.signals), true, 'the signal table is frozen');
eq(os.constants.errno.ENOENT, require('constants').ENOENT, 'and agree with the legacy constants module');

// --- tty ---------------------------------------------------------------------------------

eq(typeof tty.isatty(0), 'boolean', 'isatty answers');
eq(tty.isatty(-1), false, 'a negative descriptor is not a terminal');
eq(tty.isatty('zero'), false, 'nor is a string');
eq(tty.isatty(1e9), false, 'nor a descriptor that is not open');

const file = fs.openSync(__filename, 'r');

eq(tty.isatty(file), false, 'a file is not a terminal');
throwsCode(() => new tty.ReadStream(file), 'ERR_TTY_INIT_FAILED', 'tty.ReadStream refuses a file');
fs.closeSync(file);
eq(typeof tty.WriteStream.prototype.getColorDepth, 'function', 'WriteStream.getColorDepth');
eq(typeof tty.WriteStream.prototype.cursorTo, 'function', 'WriteStream.cursorTo');
eq(typeof tty.ReadStream.prototype.setRawMode, 'function', 'ReadStream.setRawMode');

// --- dns.lookup ------------------------------------------------------------------------------

const lookup = (...args) => new Promise(resolve => dns.lookup(...args, (err, address, family) => resolve({ err, address, family })));

throwsCode(() => dns.lookup('localhost'), 'ERR_INVALID_ARG_TYPE', 'lookup needs a callback');
throwsCode(() => dns.lookup(5, () => {}), 'ERR_INVALID_ARG_TYPE', 'and a string hostname');
throwsCode(() => dns.lookup('localhost', { family: 5 }, () => {}), 'ERR_INVALID_ARG_VALUE', 'and a real family');

async function main() {
    const literal = await lookup('127.0.0.1');

    eq(literal.address, '127.0.0.1', 'an IPv4 literal resolves to itself');
    eq(literal.family, 4, 'with family 4');

    const literal6 = await lookup('::1');

    eq(literal6.family, 6, 'an IPv6 literal has family 6');

    const local = await lookup('localhost', { family: 4 });

    eq(local.err, null, 'localhost resolves');
    eq(local.address, '127.0.0.1', 'to 127.0.0.1 when IPv4 is asked for');
    eq(local.family, 4, 'family 4');

    const byNumber = await lookup('localhost', 4);

    eq(byNumber.address, '127.0.0.1', 'the family may be given as a bare number');

    const all = await lookup('localhost', { all: true });

    eq(Array.isArray(all.address) && all.address.length >= 1, true, 'all: true yields a list');
    eq(typeof all.address[0].address, 'string', 'of { address, family }');

    const missing = await lookup('no-such-host.invalid');

    eq(missing.err.code, 'ENOTFOUND', 'a name that does not exist is ENOTFOUND');
    eq(missing.err.syscall, 'getaddrinfo', 'from getaddrinfo');
    eq(missing.err.hostname, 'no-such-host.invalid', 'and the error names the host');
    eq(missing.err.message, 'getaddrinfo ENOTFOUND no-such-host.invalid', 'in its message too');

    // Order matters: the answer must never arrive in the calling turn.
    let sameTurn = true;
    let arrivedInSameTurn;

    const pending = new Promise(resolve => dns.lookup('127.0.0.1', () => {
        arrivedInSameTurn = sameTurn;
        resolve();
    }));

    sameTurn = false;
    await pending;
    eq(arrivedInSameTurn, false, 'even a literal answers asynchronously');

    const promised = await dns.promises.lookup('localhost', { family: 4 });

    eq(promised.address, '127.0.0.1', 'dns.promises.lookup');
    eq(promised.family, 4, 'resolves to { address, family }');

    // net reports a failed resolution the same way
    const net = require('net');
    const err = await new Promise(resolve => net.connect(80, 'no-such-host.invalid').on('error', resolve));

    eq(err.code, 'ENOTFOUND', 'net.connect reports an unresolvable host as ENOTFOUND');
    eq(err.hostname, 'no-such-host.invalid', 'naming it');
}

main().then(() => {
    console.log(fail === 0 ? 'OS: all pass' : `OS: ${fail} FAILURES`);
    process.exitCode = fail === 0 ? 0 : 1;
}, err => {
    console.log('OS: threw ->', err && err.stack ? err.stack : err);
    process.exitCode = 1;
});
