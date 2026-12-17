// Provenance: Node.js v26.13.1 (lib/internal/freelist.js)
//   https://github.com/nodejs/node @ v26.13.1
//   License: MIT (Joyent, Inc. and other Node contributors).
//   Harvested 2026-12-16.
//   Local modifications: none.
//
// After harvest this is first-party code (runtime/DEPENDENCIES.md, tier 2).

'use strict';

const {
  ReflectApply,
} = primordials;

class FreeList {
  constructor(name, max, ctor) {
    this.name = name;
    this.ctor = ctor;
    this.max = max;
    this.list = [];
  }

  alloc() {
    return this.list.length > 0 ?
      this.list.pop() :
      ReflectApply(this.ctor, this, arguments);
  }

  free(obj) {
    if (this.list.length < this.max) {
      this.list.push(obj);
      return true;
    }
    return false;
  }
}

module.exports = FreeList;
