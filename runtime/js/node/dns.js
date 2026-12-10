// node:dns — lookup, which is the half that asks the operating system.
//
// dns.lookup goes through getaddrinfo, so it honors /etc/hosts and whatever the
// system resolver is configured to do; it is what net.connect uses and what
// nearly all code means by "resolve this name".
//
// The dns.resolve* family is a different thing: it speaks the DNS protocol
// directly, which in Node means the c-ares library. This runtime does not carry
// one, so those are omissions — see runtime/docs/omissions.md.

'use strict';

const net = require('net');

const binding = __native.net;

const RESOLVE_REASON = 'it speaks the DNS protocol directly, which needs a resolver library this runtime ' +
    'does not carry; dns.lookup uses the system resolver and covers ordinary name resolution';

function invalidArg(name, expected, actual) {
    const err = new TypeError(`The "${name}" argument must be of type ${expected}. Received ${actual === null ? 'null' : typeof actual}`);

    err.code = 'ERR_INVALID_ARG_TYPE';

    return err;
}

// getaddrinfo's failures, in Node's vocabulary: a name that does not exist is
// ENOTFOUND, and the error says which name.
function lookupError(err, hostname) {
    const code = err.code === 'EAI_NONAME' || err.code === 'EAI_NODATA' || err.code === 'ENOENT' ? 'ENOTFOUND' : err.code;
    const out = new Error(`getaddrinfo ${code} ${hostname}`);

    out.errno = err.errno;
    out.code = code;
    out.syscall = 'getaddrinfo';
    out.hostname = hostname;

    return out;
}

function normalizeFamily(family) {
    if (family === undefined || family === null || family === 0) {
        return 0;
    }

    if (family === 4 || family === 'IPv4') {
        return 4;
    }

    if (family === 6 || family === 'IPv6') {
        return 6;
    }

    const err = new TypeError(`The property 'options.family' must be one of: 0, 4, 6. Received ${String(family)}`);

    err.code = 'ERR_INVALID_ARG_VALUE';

    throw err;
}

function lookup(hostname, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    } else if (typeof options === 'number' || typeof options === 'string') {
        options = { family: options };
    } else if (options === undefined || options === null) {
        options = {};
    } else if (typeof options !== 'object') {
        throw invalidArg('options', 'number or object', options);
    }

    if (typeof callback !== 'function') {
        throw invalidArg('callback', 'function', callback);
    }

    if (hostname !== undefined && hostname !== null && typeof hostname !== 'string') {
        throw invalidArg('hostname', 'string', hostname);
    }

    const family = normalizeFamily(options.family);
    const all = options.all === true;

    const answer = (addresses) => {
        if (all) {
            callback(null, addresses);
        } else {
            callback(null, addresses[0].address, addresses[0].family);
        }
    };

    // Nothing to resolve: Node answers null rather than failing.
    if (!hostname) {
        process.nextTick(() => (all ? callback(null, []) : callback(null, null, family === 6 ? 6 : 4)));

        return {};
    }

    // Already an address: no lookup, but still asynchronous.
    const literal = net.isIP(hostname);

    if (literal !== 0) {
        process.nextTick(answer, [{ address: hostname, family: literal }]);

        return {};
    }

    binding.lookup(hostname, family, (err, addresses) => {
        try {
            if (err) {
                callback(lookupError(err, hostname));
            } else if (addresses.length === 0) {
                callback(lookupError({ code: 'ENOTFOUND', errno: -3008 }, hostname));
            } else {
                answer(addresses);
            }
        } catch (thrown) {
            __native.handleUncaught(thrown);
        }
    });

    return {};
}

Object.defineProperty(lookup, Symbol.for('nodejs.util.promisify.custom'), {
    value: (hostname, options) => lookupPromise(hostname, options)
});

function lookupPromise(hostname, options) {
    return new Promise((resolve, reject) => {
        const all = typeof options === 'object' && options !== null && options.all === true;

        lookup(hostname, options ?? {}, (err, address, family) => {
            if (err) {
                reject(err);
            } else {
                resolve(all ? address : { address, family });
            }
        });
    });
}

const omitted = name => __native.omitted(`dns.${name}`, RESOLVE_REASON);

const resolverNames = [
    'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr',
    'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse', 'lookupService'
];

const promises = { lookup: lookupPromise };

module.exports = {
    lookup,
    promises,

    // getaddrinfo hint flags, as Node names them.
    ADDRCONFIG: 1024,
    V4MAPPED: 2048,
    ALL: 256,

    // There is no resolver to configure, so there are no servers to list.
    getServers: () => [],
    setServers: omitted('setServers'),
    getDefaultResultOrder: () => 'verbatim',
    setDefaultResultOrder: () => {},
    Resolver: omitted('Resolver'),

    NODATA: 'ENODATA',
    FORMERR: 'EFORMERR',
    SERVFAIL: 'ESERVFAIL',
    NOTFOUND: 'ENOTFOUND',
    NOTIMP: 'ENOTIMP',
    REFUSED: 'EREFUSED',
    BADQUERY: 'EBADQUERY',
    BADNAME: 'EBADNAME',
    BADFAMILY: 'EBADFAMILY',
    BADRESP: 'EBADRESP',
    CONNREFUSED: 'ECONNREFUSED',
    TIMEOUT: 'ETIMEOUT',
    EOF: 'EOF',
    FILE: 'EFILE',
    NOMEM: 'ENOMEM',
    DESTRUCTION: 'EDESTRUCTION',
    BADSTR: 'EBADSTR',
    BADFLAGS: 'EBADFLAGS',
    NONAME: 'ENONAME',
    BADHINTS: 'EBADHINTS',
    NOTINITIALIZED: 'ENOTINITIALIZED',
    LOADIPHLPAPI: 'ELOADIPHLPAPI',
    ADDRGETNETWORKPARAMS: 'EADDRGETNETWORKPARAMS',
    CANCELLED: 'ECANCELLED'
};

for (const name of resolverNames) {
    module.exports[name] = omitted(name);
    promises[name] = __native.omitted(`dns.promises.${name}`, RESOLVE_REASON);
}
