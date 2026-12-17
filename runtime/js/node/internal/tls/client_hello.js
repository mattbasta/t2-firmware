// Reads the first message of a TLS connection, for a server.
//
// Which certificate to use, which protocol to agree on and whether to resume a
// session are all up to JS, which may take its time over them, and they depend
// on what is in this message. So it is read here first, and given to mbedTLS
// when the answers are in (runtime/src/tls.c).
//
// Nothing is decided here about whether the message is a good one. If it makes
// no sense, mbedTLS gets it as it is and says what is wrong.

'use strict';

// A ClientHello has to fit in one record for mbedTLS.
const LIMIT = 16 * 1024 + 1024;

const HANDSHAKE = 22;
const CLIENT_HELLO = 1;
const extensions = { SERVER_NAME: 0, STATUS_REQUEST: 5, ALPN: 16, SESSION_TICKET: 35, SUPPORTED_VERSIONS: 43 };

class Truncated extends Error {}

class Reader {
    constructor(bytes) {
        this.bytes = bytes;
        this.at = 0;
    }

    get left() {
        return this.bytes.length - this.at;
    }

    take(length) {
        if (length > this.left) {
            throw new Truncated();
        }

        this.at += length;

        return this.bytes.subarray(this.at - length, this.at);
    }

    number(size) {
        return this.take(size).readUIntBE(0, size);
    }

    // Something with its length before it.
    vector(size) {
        return this.take(this.number(size));
    }
}

// The message, put together from the records it came in, or undefined if there
// is more to come.
function assemble(bytes) {
    const records = new Reader(bytes);
    const parts = [];
    let length = 0;

    while (records.left >= 5) {
        if (records.number(1) !== HANDSHAKE) {
            throw new Truncated();
        }

        records.take(2);

        const size = records.number(2);

        if (size > records.left) {
            return undefined;
        }

        parts.push(records.take(size));
        length += size;

        const message = parts.length === 1 ? parts[0] : Buffer.concat(parts, length);

        if (length >= 4) {
            if (message[0] !== CLIENT_HELLO) {
                throw new Truncated();
            }

            const wanted = 4 + message.readUIntBE(1, 3);

            if (length >= wanted) {
                return message.subarray(4, wanted);
            }
        }
    }

    return undefined;
}

function readServerName(bytes) {
    const names = new Reader(new Reader(bytes).vector(2));

    while (names.left > 0) {
        const type = names.number(1);
        const name = names.vector(2);

        // What cannot be in a name has no business going to a callback as one.
        if (type === 0 && name.length > 0 && !name.includes(0)) {
            return name.toString('latin1');
        }
    }

    return undefined;
}

// undefined: there is more to come. Otherwise an object, with nothing but
// defaults in it for what is not a ClientHello.
function readClientHello(bytes) {
    const hello = {
        valid: false,
        sessionId: Buffer.alloc(0),
        tlsTicket: false,
        servername: undefined,
        ocsp: false,
        alpn: undefined,
        versions: [] // empty from a client that has none after TLS 1.2
    };

    if (bytes.length > 0 && bytes[0] !== HANDSHAKE) {
        // Somebody speaking HTTP is told so, as OpenSSL does it.
        const start = bytes.toString('latin1', 0, 5);

        if (/^(GET |POST |HEAD |PUT )/.test(start)) {
            hello.mistake = 'http request';
        } else if (start === 'CONNE') {
            hello.mistake = 'https proxy request';
        }

        // The start of one of those, which may yet turn out to be something else.
        return bytes.length < 5 && !hello.mistake ? undefined : hello;
    }

    try {
        const body = assemble(bytes);

        if (body === undefined) {
            return bytes.length > LIMIT ? hello : undefined;
        }

        const message = new Reader(body);

        message.take(2 + 32); // version, random

        const sessionId = Buffer.from(message.vector(1));

        message.vector(2); // cipher suites
        message.vector(1); // compression methods

        const list = new Reader(message.left > 0 ? message.vector(2) : Buffer.alloc(0));

        while (list.left > 0) {
            const type = list.number(2);
            const value = list.vector(2);

            switch (type) {
            case extensions.SERVER_NAME:
                hello.servername = readServerName(value);
                break;
            case extensions.STATUS_REQUEST:
                hello.ocsp = true;
                break;
            case extensions.ALPN:
                hello.alpn = Buffer.from(new Reader(value).vector(2));
                break;
            case extensions.SESSION_TICKET:
                hello.tlsTicket = value.length > 0;
                break;
            case extensions.SUPPORTED_VERSIONS: {
                const versions = new Reader(new Reader(value).vector(1));

                while (versions.left > 0) {
                    hello.versions.push(versions.number(2));
                }

                break;
            }
            }
        }

        hello.sessionId = sessionId;
        hello.valid = true;
    } catch (err) {
        if (!(err instanceof Truncated)) {
            throw err;
        }
    }

    return hello;
}

module.exports = { readClientHello };
