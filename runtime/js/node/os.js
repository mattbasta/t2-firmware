// node:os.
//
// Shaping over the queries in runtime/src/os.c: grouping interface addresses
// by name, computing CIDR strings, and arranging the platform's constants into
// the tree Node publishes.

'use strict';

const binding = __native.os;
const flat = __native.constants;

// --- constants -------------------------------------------------------------------

function pick(test, rename = name => name) {
    const out = {};

    for (const [name, value] of Object.entries(flat)) {
        if (test(name)) {
            out[rename(name)] = value;
        }
    }

    return out;
}

// The numbers come from the target's headers, which is the point: MIPS does not
// use the generic Linux errno table, so these differ between the board and the
// machine this was written on.
// Only the signal table is frozen, which is what Node does.
const constants = {
    UV_UDP_REUSEADDR: 4,
    dlopen: pick(name => name.startsWith('RTLD_')),
    errno: pick(name => /^E[A-Z0-9]+$/.test(name)),
    signals: Object.freeze(pick(name => /^SIG[A-Z0-9]+$/.test(name))),
    priority: pick(name => name.startsWith('PRIORITY_'))
};

// --- network interfaces ------------------------------------------------------------

function prefixLength(netmask, family) {
    if (family === 'IPv4') {
        let bits = 0;

        for (const part of netmask.split('.')) {
            let octet = Number(part);

            while (octet & 0x80) {
                bits++;
                octet = (octet << 1) & 0xff;
            }
        }

        return bits;
    }

    let bits = 0;

    for (const group of netmask.split(':')) {
        if (group === '') {
            continue;
        }

        let value = parseInt(group, 16);

        while (value & 0x8000) {
            bits++;
            value = (value << 1) & 0xffff;
        }
    }

    return bits;
}

function networkInterfaces() {
    const result = {};

    for (const entry of binding.interfaces()) {
        const { name, ...address } = entry;

        address.cidr = `${address.address}/${prefixLength(address.netmask, address.family)}`;

        // Node's key order, which shows when these are printed.
        const ordered = {
            address: address.address,
            netmask: address.netmask,
            family: address.family,
            mac: address.mac,
            internal: address.internal,
            cidr: address.cidr
        };

        if (address.family === 'IPv6') {
            ordered.scopeid = address.scopeid;
        }

        (result[name] ??= []).push(ordered);
    }

    return result;
}

// --- the rest -------------------------------------------------------------------------

function tmpdir() {
    let path = process.env.TMPDIR || process.env.TMP || process.env.TEMP || '/tmp';

    if (path.length > 1 && path.endsWith('/')) {
        path = path.slice(0, -1);
    }

    return path;
}

function userInfo(options) {
    const info = binding.user();

    if (options && options.encoding === 'buffer') {
        for (const key of ['username', 'homedir', 'shell']) {
            if (info[key] !== null) {
                info[key] = Buffer.from(info[key]);
            }
        }
    }

    return info;
}

function invalidArg(name, expected, actual) {
    const err = new TypeError(`The "${name}" argument must be of type ${expected}. Received ${actual === null ? 'null' : typeof actual}`);

    err.code = 'ERR_INVALID_ARG_TYPE';

    return err;
}

function validatePid(pid) {
    if (pid === undefined) {
        return 0;
    }

    if (typeof pid !== 'number') {
        throw invalidArg('pid', 'number', pid);
    }

    if (!Number.isInteger(pid)) {
        const err = new RangeError(`The value of "pid" is out of range. It must be an integer. Received ${pid}`);

        err.code = 'ERR_OUT_OF_RANGE';

        throw err;
    }

    return pid;
}

function getPriority(pid) {
    return binding.priority(validatePid(pid));
}

function setPriority(pid, priority) {
    if (priority === undefined) {
        priority = pid;
        pid = 0;
    }

    if (typeof priority !== 'number') {
        throw invalidArg('priority', 'number', priority);
    }

    if (!Number.isInteger(priority) || priority < -20 || priority > 19) {
        const err = new RangeError(`The value of "priority" is out of range. It must be >= -20 && <= 19. Received ${priority}`);

        err.code = 'ERR_OUT_OF_RANGE';

        throw err;
    }

    binding.priority(validatePid(pid), priority);
}

// Each of these also answers when coerced to a string, which is how Node lets
// `${os.hostname}` work; era code does it by accident and it should not break.
function withPrimitive(fn) {
    fn[Symbol.toPrimitive] = () => fn();

    return fn;
}

const endianness = () => (new Uint8Array(new Uint16Array([1]).buffer)[0] === 1 ? 'LE' : 'BE');

module.exports = {
    constants,

    arch: withPrimitive(() => process.arch),
    platform: withPrimitive(() => process.platform),
    type: withPrimitive(() => binding.uname().sysname),
    release: withPrimitive(() => binding.uname().release),
    version: withPrimitive(() => binding.uname().version),
    machine: withPrimitive(() => binding.uname().machine),
    hostname: withPrimitive(() => binding.hostname()),
    homedir: withPrimitive(() => binding.homedir()),
    tmpdir: withPrimitive(tmpdir),
    endianness: withPrimitive(endianness),
    uptime: withPrimitive(() => binding.uptime()),
    totalmem: withPrimitive(() => binding.memory().total),
    freemem: withPrimitive(() => binding.memory().free),
    availableParallelism: withPrimitive(() => binding.parallelism()),

    loadavg: () => binding.loadavg(),
    cpus: () => binding.cpus(),
    networkInterfaces,
    userInfo,
    getPriority,
    setPriority
};

// Read-only, as on Node: code that assigns to os.EOL is told so rather than
// silently changing what every other module sees.
Object.defineProperties(module.exports, {
    EOL: { value: '\n', enumerable: true, writable: false, configurable: true },
    devNull: { value: '/dev/null', enumerable: true, writable: false, configurable: true }
});
