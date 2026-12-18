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

// Node keeps one function that warns once, and whether to is asked each time.
// A code is warned about once however many of these carry it.
const codesWarned = new Set();

function getDeprecationWarningEmitter(code, message, deprecated, useEmitSync, shouldEmit = () => true) {
    let warned = false;

    return function (...args) {
        if (!warned && !process.noDeprecation && shouldEmit(...args)) {
            warned = true;

            if (code === undefined || !codesWarned.has(code)) {
                codesWarned.add(code);
                process.emitWarning(message, 'DeprecationWarning', code, deprecated);
            }
        }
    };
}

function deprecateInstantiation(target, code, ...args) {
    getDeprecationWarningEmitter(
        code, `Instantiating ${target.name} without the 'new' keyword has been deprecated.`, target)();

    return Reflect.construct(target, args);
}

const experimentsWarned = new Set();

function emitExperimentalWarning(feature) {
    if (!experimentsWarned.has(feature)) {
        experimentsWarned.add(feature);
        process.emitWarning(`${feature} is an experimental feature and might change at any time`, 'ExperimentalWarning');
    }
}

// WebCrypto's limit on getRandomValues() has an error of its own.
class QuotaExceededError extends DOMException {
    constructor(message) {
        super(message, 'QuotaExceededError');
    }
}

module.exports = {
    QuotaExceededError,
    assertCrypto() {}, // a build of Node can be without it
    assignFunctionName,
    cachedResult,
    deprecateInstantiation,
    emitExperimentalWarning,
    deprecate: (...args) => require('util').deprecate(...args),
    // Node hands these numbers to C++ along with the names. Nothing here reads them.
    encodingsMap: {},
    filterDuplicateStrings,
    getDeprecationWarningEmitter,
    lazyDOMException: (message, name) => new DOMException(message, name),
    getLazy,
    kEmptyObject,
    normalizeEncoding,
    once,
    promisify,
    spliceOne
};
