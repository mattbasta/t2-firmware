// NODE_DEBUG logging. Node's takes a second argument, a setter the caller uses
// to replace its own `debug` with the resolved function, so that a disabled
// section costs one empty call. Resolving at once comes to the same thing.

'use strict';

function noop() {
    // This section is not in NODE_DEBUG.
}

exports.debuglog = function debuglog(section) {
    return process.env.NODE_DEBUG ? require('util').debuglog(section) : noop;
};
