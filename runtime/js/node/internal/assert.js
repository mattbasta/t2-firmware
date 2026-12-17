// Provenance: Node.js v26.13.1 (lib/internal/assert.js)
//   https://github.com/nodejs/node @ v26.13.1
//   License: MIT (Joyent, Inc. and other Node contributors).
//   Harvested 2026-12-16.
//   Local modifications: none.
//
// After harvest this is first-party code (runtime/DEPENDENCIES.md, tier 2).

'use strict';

let error;
function lazyError() {
  return error ??= require('internal/errors').codes.ERR_INTERNAL_ASSERTION;
}

function assert(value, message) {
  if (!value) {
    const ERR_INTERNAL_ASSERTION = lazyError();
    throw new ERR_INTERNAL_ASSERTION(message);
  }
}

function fail(message) {
  const ERR_INTERNAL_ASSERTION = lazyError();
  throw new ERR_INTERNAL_ASSERTION(message);
}

assert.fail = fail;

module.exports = assert;
