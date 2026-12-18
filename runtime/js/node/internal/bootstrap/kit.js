// primordials and internalBinding — what Node hands every file in its lib/.
//
// Node captures its primordials so that user code which patches
// Array.prototype cannot break the runtime's insides. These are that only
// incidentally: they are captured before user code runs, but the reason they
// exist is that Node's source is written against the names, and a harvested
// file that runs unedited is one that can be compared with upstream
// (scripts/harvest-node.py). So this is the list the harvested files use, not
// Node's whole set; a missing one shows up as an undefined at module load.

'use strict';

const { call, bind } = Function.prototype;
const uncurry = fn => call.bind(fn);
const AsyncIteratorPrototype = Object.getPrototypeOf(
    Object.getPrototypeOf(async function* () { /* only for its prototype */ }).prototype);

const typedArrayGetter = name => uncurry(
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), name).get);

exports.primordials = {
    __proto__: null,

    AggregateError,
    Array,
    ArrayBuffer,
    BigInt,
    Boolean,
    DataView,
    Date,
    Error,
    Number,
    Promise,
    RangeError,
    RegExp,
    String,
    Symbol,
    SyntaxError,
    TypeError,
    Uint32Array,
    Uint8Array,
    decodeURIComponent,

    ArrayBufferIsView: ArrayBuffer.isView,
    ArrayBufferPrototypeGetByteLength: uncurry(Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get),
    ArrayIsArray: Array.isArray,
    ArrayPrototypeFill: uncurry(Array.prototype.fill),
    ArrayPrototypeFilter: uncurry(Array.prototype.filter),
    ArrayPrototypeForEach: uncurry(Array.prototype.forEach),
    ArrayPrototypeIncludes: uncurry(Array.prototype.includes),
    ArrayPrototypeIndexOf: uncurry(Array.prototype.indexOf),
    ArrayPrototypeJoin: uncurry(Array.prototype.join),
    ArrayPrototypeMap: uncurry(Array.prototype.map),
    ArrayPrototypePop: uncurry(Array.prototype.pop),
    ArrayPrototypePush: uncurry(Array.prototype.push),
    ArrayPrototypeShift: uncurry(Array.prototype.shift),
    ArrayPrototypeSlice: uncurry(Array.prototype.slice),
    ArrayPrototypeSplice: uncurry(Array.prototype.splice),
    ArrayPrototypeUnshift: uncurry(Array.prototype.unshift),
    AsyncIteratorPrototype,
    BigIntPrototypeToString: uncurry(BigInt.prototype.toString),
    DataViewPrototypeGetBuffer: uncurry(Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer').get),
    DataViewPrototypeGetByteLength: uncurry(Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength').get),
    DataViewPrototypeGetByteOffset: uncurry(Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset').get),
    DataViewPrototypeGetUint8: uncurry(DataView.prototype.getUint8),
    DateNow: Date.now,
    ErrorCaptureStackTrace: Error.captureStackTrace,
    FunctionPrototypeBind: uncurry(bind),
    FunctionPrototypeCall: uncurry(call),
    FunctionPrototypeSymbolHasInstance: uncurry(Function.prototype[Symbol.hasInstance]),
    JSONParse: JSON.parse,
    JSONStringify: JSON.stringify,
    MathAbs: Math.abs,
    MathFloor: Math.floor,
    MathMax: Math.max,
    MathMin: Math.min,
    NumberIsFinite: Number.isFinite,
    NumberIsInteger: Number.isInteger,
    NumberIsNaN: Number.isNaN,
    NumberIsSafeInteger: Number.isSafeInteger,
    NumberMAX_SAFE_INTEGER: Number.MAX_SAFE_INTEGER,
    NumberMIN_SAFE_INTEGER: Number.MIN_SAFE_INTEGER,
    NumberParseInt: Number.parseInt,
    NumberPrototypeToString: uncurry(Number.prototype.toString),
    ObjectAssign: Object.assign,
    ObjectDefineProperties: Object.defineProperties,
    ObjectDefineProperty: Object.defineProperty,
    ObjectEntries: Object.entries,
    ObjectFreeze: Object.freeze,
    ObjectGetOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
    ObjectGetPrototypeOf: Object.getPrototypeOf,
    ObjectHasOwn: Object.hasOwn,
    ObjectKeys: Object.keys,
    ObjectPrototypeHasOwnProperty: uncurry(Object.prototype.hasOwnProperty),
    ObjectSetPrototypeOf: Object.setPrototypeOf,
    ObjectValues: Object.values,
    PromisePrototypeThen: uncurry(Promise.prototype.then),
    PromiseReject: Promise.reject.bind(Promise),
    PromiseResolve: Promise.resolve.bind(Promise),
    PromiseWithResolvers: Promise.withResolvers.bind(Promise),
    ReflectApply: Reflect.apply,
    ReflectConstruct: Reflect.construct,
    ReflectOwnKeys: Reflect.ownKeys,
    RegExpPrototypeExec: uncurry(RegExp.prototype.exec),
    StringFromCharCode: String.fromCharCode,
    StringFromCharCodeApply: (codes) => String.fromCharCode.apply(null, codes),
    StringPrototypeEndsWith: uncurry(String.prototype.endsWith),
    StringPrototypeIncludes: uncurry(String.prototype.includes),
    StringPrototypeIndexOf: uncurry(String.prototype.indexOf),
    StringPrototypePadStart: uncurry(String.prototype.padStart),
    StringPrototypeReplace: uncurry(String.prototype.replace),
    StringPrototypeSlice: uncurry(String.prototype.slice),
    StringPrototypeSplit: uncurry(String.prototype.split),
    StringPrototypeStartsWith: uncurry(String.prototype.startsWith),
    StringPrototypeToLowerCase: uncurry(String.prototype.toLowerCase),
    StringPrototypeToUpperCase: uncurry(String.prototype.toUpperCase),
    StringPrototypeTrim: uncurry(String.prototype.trim),
    SymbolAsyncDispose: Symbol.asyncDispose ?? Symbol.for('Symbol.asyncDispose'),
    SymbolAsyncIterator: Symbol.asyncIterator,
    SymbolDispose: Symbol.dispose ?? Symbol.for('Symbol.dispose'),
    SymbolFor: Symbol.for,
    SymbolHasInstance: Symbol.hasInstance,
    SymbolIterator: Symbol.iterator,
    SymbolSpecies: Symbol.species,
    TypedArrayPrototypeFill: uncurry(Uint8Array.prototype.fill),
    TypedArrayPrototypeGetBuffer: typedArrayGetter('buffer'),
    TypedArrayPrototypeGetByteLength: typedArrayGetter('byteLength'),
    TypedArrayPrototypeGetByteOffset: typedArrayGetter('byteOffset'),
    TypedArrayPrototypeGetLength: typedArrayGetter('length'),
    TypedArrayPrototypeGetSymbolToStringTag: uncurry(Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get),
    TypedArrayPrototypeIncludes: uncurry(Uint8Array.prototype.includes),
    TypedArrayPrototypeSet: uncurry(Uint8Array.prototype.set),

    // Node's Safe* are subclasses with frozen prototypes, for the same
    // monkey-patching reason. Plain ones behave identically.
    SafeArrayIterator: class SafeArrayIterator {
        constructor(array) {
            return array[Symbol.iterator]();
        }
    },
    SafeMap: Map,
    SafeSet: Set,
    SafeWeakMap: WeakMap
};

// XOR with a repeating four-byte key, packed low byte first: WebSocket framing.
function mask(source, output, offset, length, key) {
    if (length === 0) {
        return true;
    }

    let from = new Uint8Array(source.buffer, source.byteOffset, length);
    const to = new Uint8Array(output.buffer, output.byteOffset + offset, length);

    // Overlapping is allowed, and behaves as if the source had been copied.
    if (from.buffer === to.buffer && from.byteOffset !== to.byteOffset) {
        from = from.slice();
    }

    for (let i = 0; i < length; i++) {
        to[i] = from[i] ^ (key >>> ((i & 3) * 8));
    }

    return true;
}

// An address as it is always written, so that two can be compared, or undefined
// if it is not one.
function canonicalizeIP(address) {
    const family = require('net').isIP(address);

    if (family !== 6) {
        return family === 4 ? address : undefined;
    }

    // A scope only means something on this machine, and URLs have no place for it.
    return new URL(`http://[${address.split('%')[0]}]`).hostname.slice(1, -1);
}

// Node's C++ bindings, by the names its lib/ asks for. Only the ones a
// harvested file reaches for exist, and each is a module of its own so that
// asking for one does not load the rest.
exports.internalBinding = function internalBinding(name) {
    switch (name) {
    case 'constants':
        // Flat, so it answers to more than signal names; its one reader only
        // asks whether a SIG* name is in it.
        return {
            os: { signals: __native.constants },
            get crypto() {
                return require('internal/crypto/constants');
            },
            get zlib() {
                return require('internal/zlib/binding').constants;
            }
        };
    case 'http_parser':
        return require('internal/http_parser');
    case 'buffer':
        return { mask };
    case 'crypto':
        return require('internal/crypto/binding');
    case 'messaging':
        return { QuotaExceededError: require('internal/util').QuotaExceededError };
    case 'zlib':
        return require('internal/zlib/binding');
    case 'tls_wrap':
        return require('internal/tls/handle');
    case 'tcp_wrap':
        return { TCP: require('internal/tls/handle').Unconnected, constants: {} };
    case 'pipe_wrap':
        return { Pipe: require('internal/tls/handle').Unconnected, constants: {} };
    case 'cares_wrap':
        return { canonicalizeIP };
    case 'symbols':
        return { onpskexchange: Symbol('onpskexchange') };
    default:
        throw new Error(`No such binding: ${name}`);
    }
};
