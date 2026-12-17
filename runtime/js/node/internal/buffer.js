// Node's FastBuffer is the class behind Buffer, constructed directly over an
// ArrayBuffer. Ours is Buffer itself; a constructor may return what it likes.

'use strict';

const { Buffer } = require('buffer');

exports.FastBuffer = function FastBuffer(arrayBuffer, byteOffset, length) {
    return Buffer.from(arrayBuffer, byteOffset, length);
};
