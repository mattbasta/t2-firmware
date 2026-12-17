// The parts of Node's lib/internal/util.js the harvested modules use.
//
// once, getLazy, spliceOne and assignFunctionName are Node's (v26.13.1, MIT).

'use strict';

const kEmptyObject = Object.freeze({ __proto__: null });

function once(callback, { preserveReturnValue = false } = kEmptyObject) {
    let called = false;
    let returnValue;

    return function (...args) {
        if (called) {
            return returnValue;
        }

        called = true;

        const result = Reflect.apply(callback, this, args);

        returnValue = preserveReturnValue ? result : undefined;

        return result;
    };
}

function getLazy(initializer) {
    let value;
    let initialized = false;

    return function () {
        if (!initialized) {
            value = initializer();
            initialized = true;
        }

        return value;
    };
}

function spliceOne(list, index) {
    for (; index + 1 < list.length; index++) {
        list[index] = list[index + 1];
    }

    list.pop();
}

function assignFunctionName(name, fn, descriptor = kEmptyObject) {
    if (typeof name !== 'string') {
        name = `[${name.description}]`;
    }

    return Object.defineProperty(fn, 'name', {
        writable: false,
        enumerable: false,
        configurable: true,
        ...Object.getOwnPropertyDescriptor(fn, 'name'),
        ...descriptor,
        value: name
    });
}

// util.promisify itself, reached lazily: `promisify.custom` is wanted at load by
// stream and net, promisify() only when called, and util is a large module.
function promisify(original) {
    return require('util').promisify(original);
}

promisify.custom = Symbol.for('nodejs.util.promisify.custom');

function normalizeEncoding(encoding) {
    const { Buffer } = require('buffer');

    if (encoding === undefined || encoding === null || encoding === '') {
        return 'utf8';
    }

    return Buffer.isEncoding(encoding) ? String(encoding).toLowerCase() : undefined;
}

// One of each, whatever their case, in order.
function filterDuplicateStrings(items, low) {
    const found = new Map();

    for (const item of items) {
        const key = item.toLowerCase();

        found.set(key, low ? key : item);
    }

    return [...found.values()].sort();
}

// A fresh copy of the same list every time.
function cachedResult(fn) {
    let result;

    return () => (result ??= fn()).slice();
}

module.exports = {
    assertCrypto() {}, // a build of Node can be without it
    assignFunctionName,
    cachedResult,
    filterDuplicateStrings,
    getLazy,
    kEmptyObject,
    normalizeEncoding,
    once,
    promisify,
    spliceOne
};
