// NODE_DEBUG logging. Node's takes a second argument, a setter the caller uses
// to replace its own `debug` with the resolved function, so that a disabled
// section costs one empty call. Resolving at once comes to the same thing.

'use strict';

function noop() {
    // This section is not in NODE_DEBUG.
}

const warned = new Set();

exports.debuglog = function debuglog(section) {
    if (!process.env.NODE_DEBUG) {
        return noop;
    }

    const { debuglog } = require('util');
    const enabled = process.env.NODE_DEBUG.toLowerCase().split(/[\s,]+/).some(name => name === section || name === '*');

    if (enabled && section.startsWith('http') && !warned.has(section)) {
        warned.add(section);
        process.emitWarning(`Setting the NODE_DEBUG environment variable to '${section}' can expose sensitive ` +
            'data (such as passwords, tokens and authentication headers) in the resulting log.');
    }

    return debuglog(section);
};
