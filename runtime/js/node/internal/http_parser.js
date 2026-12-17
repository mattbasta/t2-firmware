// HTTPParser and ConnectionsList, as Node's _http_*.js files know them.
//
// The parser is runtime/src/http.c; this is the difference between what that
// offers and what Node's C++ binding does. A parser here *is* the native object,
// given this class's prototype, so a callback installed as parser[kOnBody] is
// found where the native side looks for it.

'use strict';

const { parser: nativeParser, prototype, constants, methods, allMethods } = __native.http;

const { kOnBodyRange, ...nodeConstants } = constants;
const kChunk = Symbol('chunk');
const kList = Symbol('connections');

function parseError({ bytesParsed, code, reason }) {
    return Object.assign(new Error('Parse Error'), { bytesParsed, code, reason });
}

class HTTPParser {
    constructor() {
        return Object.setPrototypeOf(nativeParser(), new.target.prototype);
    }

    // `resource` is for async_hooks, which are not implemented here.
    initialize(type, resource, maxHeaderSize, lenientFlags, connections) {
        super.initialize(type, maxHeaderSize || 16 * 1024, lenientFlags ?? 0);
        this[kList]?.delete(this);
        this[kList] = connections ?? undefined;
        connections?.add(this);
    }

    // The number of bytes parsed, or an Error describing why it stopped.
    execute(chunk) {
        if (chunk.length === 0) {
            return 0;
        }

        // A callback may feed the same parser again before returning.
        const outer = this[kChunk];

        this[kChunk] = chunk;

        try {
            const result = super.execute(chunk);

            return typeof result === 'number' ? result : parseError(result);
        } finally {
            this[kChunk] = outer;
        }
    }

    // Where in the current chunk some of the body is.
    [kOnBodyRange](start, end) {
        this[constants.kOnBody]?.(this[kChunk].subarray(start, end));
    }

    finish() {
        const result = super.finish();

        return result === undefined ? undefined : parseError(result);
    }

    getCurrentBuffer() {
        return this[kChunk];
    }

    // Off the server's list, and silent from now on.
    remove() {
        this.release();
        this[kList]?.delete(this);
        this[kList] = undefined;
    }

    close() {
        this.remove();
    }

    free() {
        // Tells async_hooks the resource is gone. Nothing to tell.
    }

    // Node can attach a parser to a socket's handle and skip the stream. The
    // server only does so for handles that say they support it; ours do not.
    unconsume() {}
}

Object.setPrototypeOf(HTTPParser.prototype, prototype);
Object.assign(HTTPParser, nodeConstants);

// The connections a server has open, for closeIdleConnections() and for noticing
// the ones that take too long to say what they want.
class ConnectionsList {
    #parsers = new Set();
    #expired = new WeakSet();

    add(parser) {
        this.#parsers.add(parser);
        this.#expired.delete(parser);
    }

    delete(parser) {
        this.#parsers.delete(parser);
    }

    all() {
        return [...this.#parsers];
    }

    idle() {
        return this.all().filter(parser => parser.age() < 0 || !parser.receivedData);
    }

    active() {
        return this.all().filter(parser => parser.age() >= 0);
    }

    // Each connection is reported once; the server answers 408 and closes it.
    expired(headersTimeout, requestTimeout) {
        if (requestTimeout > 0 && headersTimeout > requestTimeout) {
            [headersTimeout, requestTimeout] = [requestTimeout, headersTimeout];
        }

        return this.all().filter(parser => {
            const age = parser.age();

            if (age < 0 || this.#expired.has(parser)) {
                return false;
            }

            const late = (headersTimeout > 0 && !parser.headersCompleted && age > headersTimeout) ||
                (requestTimeout > 0 && age > requestTimeout);

            if (late) {
                this.#expired.add(parser);
            }

            return late;
        });
    }
}

module.exports = { HTTPParser, ConnectionsList, methods, allMethods };
