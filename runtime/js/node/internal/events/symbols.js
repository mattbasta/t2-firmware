// Provenance: Node.js v26.13.1 (lib/internal/events/symbols.js)
//   https://github.com/nodejs/node @ v26.13.1
//   License: MIT (Joyent, Inc. and other Node contributors).
//   Harvested 2026-12-16.
//   Local modifications: none.
//
// After harvest this is first-party code (runtime/DEPENDENCIES.md, tier 2).

'use strict';

const {
  Symbol,
} = primordials;

const kFirstEventParam = Symbol('kFirstEventParam');

module.exports = {
  kFirstEventParam,
};
