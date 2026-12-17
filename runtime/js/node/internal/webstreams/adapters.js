// Readable.toWeb(), Writable.fromWeb() and the rest. The web streams themselves
// are here — txiki provides them as globals — but not the 1,200 lines that
// couple the two models.

'use strict';

const reason = 'converting between Node streams and web streams has not been built';
const omit = name => __native.omitted(`stream.${name}`, reason);

module.exports = {
    newStreamReadableFromReadableStream: omit('Readable.fromWeb'),
    newReadableStreamFromStreamReadable: omit('Readable.toWeb'),
    newStreamWritableFromWritableStream: omit('Writable.fromWeb'),
    newWritableStreamFromStreamWritable: omit('Writable.toWeb'),
    newStreamDuplexFromReadableWritablePair: omit('Duplex.fromWeb'),
    newReadableWritablePairFromDuplex: omit('Duplex.toWeb')
};
