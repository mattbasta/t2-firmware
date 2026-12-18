// Type checks by internal slot rather than by constructor, as Node's are.

'use strict';

const { TypedArrayPrototypeGetSymbolToStringTag: tagOf } = primordials;
const classOf = value => Object.prototype.toString.call(value);

module.exports = {
    isArrayBufferView: ArrayBuffer.isView,
    isTypedArray: value => tagOf(value) !== undefined,
    isUint8Array: value => tagOf(value) === 'Uint8Array',
    isDataView: value => ArrayBuffer.isView(value) && tagOf(value) === undefined,
    isAnyArrayBuffer: value => value instanceof ArrayBuffer || value instanceof SharedArrayBuffer,
    isSharedArrayBuffer: value => value instanceof SharedArrayBuffer,
    isFloat16Array: value => tagOf(value) === 'Float16Array',
    isFloat32Array: value => tagOf(value) === 'Float32Array',
    isFloat64Array: value => tagOf(value) === 'Float64Array',
    isPromise: value => value instanceof Promise,
    isRegExp: value => value instanceof RegExp,
    isAsyncFunction: value => typeof value === 'function' && classOf(value) === '[object AsyncFunction]'
};
