// Any Duplex, as something a TLSSocket can be put on top of. Node's own file
// does the same for its C++ side; here the TLS layer is JS already, so what is
// needed is an object with the methods of a net handle.

'use strict';

const { Socket } = require('net');
const { codes: { ERR_STREAM_WRAP } } = require('internal/errors');

class StreamHandle {
    #stream;
    #onread = null;
    #listening = false;

    // Its callbacks come from wherever the stream is used, which can be the
    // middle of the program's own code (see TLSWrap).
    calledFromAnywhere = true;

    constructor(stream) {
        this.#stream = stream;
    }

    startRead(callback) {
        this.#onread = callback;

        if (!this.#listening) {
            this.#listening = true;
            this.#listen();
        }

        this.#stream.resume();
    }

    #listen() {
        const stream = this.#stream;

        const onData = chunk => {
            if (typeof chunk === 'string' || stream.readableObjectMode === true) {
                stream.pause();
                stream.removeListener('data', onData);
                this.onmistake(new ERR_STREAM_WRAP());

                return;
            }

            this.#onread(chunk);
        };

        stream.on('data', onData);

        if (stream.readableEnded) {
            this.#onread(null);
        } else {
            stream.once('end', () => this.#onread(null));
        }
    }

    stopRead() {
        this.#stream.pause();
    }

    write(buffers, callback) {
        let waiting = buffers.length;
        let failure = null;

        this.#stream.cork?.();

        for (const buffer of buffers) {
            this.#stream.write(buffer, err => {
                failure ??= err;

                if (--waiting === 0) {
                    callback(failure);
                }
            });
        }

        this.#stream.uncork?.();
    }

    shutdown(callback) {
        // That it has ended already is no news, and the reason it did may be on
        // its way in an alert.
        this.#stream.end(() => callback());
    }

    close(callback) {
        this.#stream.destroy();
        setImmediate(callback);
    }

    ref() {
        this.#stream.ref?.();
    }

    unref() {
        this.#stream.unref?.();
    }

    sockname(remote) {
        const stream = this.#stream;
        const side = remote ? 'remote' : 'local';

        return {
            address: stream[`${side}Address`],
            port: stream[`${side}Port`],
            family: stream[`${side}Family`]
        };
    }
}

module.exports = class JSStreamSocket extends Socket {
    constructor(stream) {
        stream.pause(); // a TypeError, as Node's is, for what is not a stream

        const handle = new StreamHandle(stream);

        super({ handle, manualStart: true });

        handle.onmistake = err => this.emit('error', err);
        stream.on('error', err => this.emit('error', err));
        stream.once('close', () => this.destroy());
    }
};
