// A stand-in for Node's own test/common/crypto.js, which needs all of
// node:crypto before it answers anything. What the tls and https tests ask it is
// mostly which OpenSSL they are on, because the errors differ; ours are those of
// the one Node 26 is released with.
//
// SPDX-License-Identifier: MIT

'use strict';

const { spawnSync } = require('child_process');

const VERSION = [3, 5];

let cli;

module.exports = {
    hasOpenSSL: (major = 0, minor = 0) =>
        VERSION[0] > major || (VERSION[0] === major && VERSION[1] >= minor),
    hasOpenSSL3: true,
    hasFIPS: () => false,
    isBoringSSL: false,

    // The command, or false where there is none.
    get opensslCli() {
        return cli ??= spawnSync('openssl', ['version']).status === 0 && 'openssl';
    }
};
