// TLSWrap: a net handle that encrypts what it is given and passes it on to
// another handle. What Node has in src/crypto/crypto_tls.cc.
//
// Two interfaces meet here. Towards net.Socket it has the methods of the handles
// in runtime/src/net.c, so a TLSSocket is an ordinary Socket with another
// handle. Towards Node's internal/tls/wrap.js it has those of Node's TLSWrap,
// with its callbacks: onhandshakestart, onclienthello, oncertcb, onnewsession,
// onhandshakedone, onerror.
//
// The TLS itself is a session from runtime/src/tls.c, which turns bytes into
// other bytes and calls nobody. Everything that has an order to it is here:
//
//   - A server's session is not made until its ClientHello has been read and JS
//     has answered what it asks (internal/tls/client_hello.js).
//   - Data the program wrote before the handshake was over waits for it, and
//     goes after onhandshakedone, where wrap.js checks who the other side is.
//   - What was decrypted is only ever delivered from the event loop, with
//     nothing of the program's on the stack, as data from a socket is.

'use strict';

const { codes: { ERR_TLS_RENEGOTIATION_UNSUPPORTED } } = require('internal/errors');
const { symbols: { owner_symbol } } = require('internal/async_hooks');
const { readClientHello } = require('internal/tls/client_hello');
const { findCipher } = require('internal/tls/ciphers');
const { fromMbedtls, sslError, verifyCode, verifyError } = require('internal/tls/ssl_error');
const { SecureContext } = require('internal/tls/context');
const { TLS1_2_VERSION, TLS1_3_VERSION } = require('internal/crypto/constants');

const { WANT, DONE, NEW_SESSION } = __native.tls;

const MAX_FRAGMENT = 16 * 1024;

// How much to encrypt at a time, so that a large write does not need its size
// again, and again as it grows, for the result.
const PIECE = 4 * MAX_FRAGMENT;

const INVALID_RECORD = -0x7200;

const UNEXPECTED_MESSAGE = 10;
const HANDSHAKE_FAILURE = 40;
const CERTIFICATE_REQUIRED = 116;
const NO_APPLICATION_PROTOCOL = 120;

const protocols = { [TLS1_2_VERSION]: 'TLSv1.2', [TLS1_3_VERSION]: 'TLSv1.3' };

const asBuffer = bytes => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);

// What a socket has for a handle before it is connected.
class Unconnected {
    close(callback) {
        process.nextTick(callback ?? (() => {}));
    }

    startRead() {}
    stopRead() {}
    ref() {}
    unref() {}
    sockname() {}
}

// An exception in one of the program's listeners, with nobody to catch it. It
// must not stop what comes after it here.
function call(fn, self, ...args) {
    try {
        return Reflect.apply(fn, self, args);
    } catch (err) {
        __native.handleUncaught(err);

        return undefined;
    }
}

// --- what a client saves of a session -----------------------------------------
//
// mbedTLS's own form of a TLS 1.3 session has neither the server's certificate
// nor whether it was any good, and a resumed session has no certificate in it to
// check again. So both go along, or a session from a server that was let through
// with rejectUnauthorized: false would come back as a trusted one. So does the
// name of the server, as it is not a session with any other.

const SESSION_MAGIC = Buffer.from('T2S1');

function packSession(bytes, servername, verdict, certificate) {
    const about = Buffer.from(JSON.stringify({
        servername,
        verdict,
        certificate: certificate && asBuffer(certificate).toString('base64')
    }));
    const length = Buffer.alloc(4);

    length.writeUInt32BE(about.length);

    return Buffer.concat([SESSION_MAGIC, length, about, bytes]);
}

// Undefined for what is not one of ours.
function unpackSession(packed) {
    if (packed.length < 8 || !packed.subarray(0, 4).equals(SESSION_MAGIC)) {
        return undefined;
    }

    const end = 8 + packed.readUInt32BE(4);

    try {
        const { servername, verdict, certificate } = JSON.parse(packed.toString('utf8', 8, end));

        return {
            servername,
            verdict,
            certificate: certificate && Buffer.from(certificate, 'base64'),
            bytes: packed.subarray(end)
        };
    } catch {
        return undefined;
    }
}

// --- TLSWrap -----------------------------------------------------------------

class TLSWrap {
    #context;
    #server;
    #session = null;
    #started = false;
    #established = false;
    #failed = false;

    // Reading: what is above us, and what the handle below has told us.
    #onread = null;
    #reading = false;
    #belowReading = false;
    #ended = false; // and has been told so
    #eof = false;

    #running = false;
    #again = false;
    #scheduled = false;

    // Writing.
    #held; // until what the socket's last owner wrote is gone
    #heldWrites = [];
    #waiting = []; // for the handshake
    #fragment = MAX_FRAGMENT;

    // What was asked for.
    #requestCert = false;
    #rejectUnauthorized = false;
    #servername = undefined;
    #alpn = undefined;
    #wantsSessions = false;
    #wantsCertCallback = false;
    #wantsAlpnCallback = false;
    #wantsOcsp = false;

    // A server's ClientHello, until the session is made.
    #early = [];
    #hello = undefined;
    #storedSession = undefined;

    // A client's session: the one to resume, and the last it was given.
    #resuming = undefined;
    #saved = undefined;

    #verdict = undefined;

    constructor(parent, context, isServer, hasActiveWrite) {
        this._parent = parent;
        this._parentWrap = null;
        this.#context = context;
        this.#server = isServer;
        this.#held = hasActiveWrite;
        this.sni_context = undefined;
        this.writeQueueSize = 0;
    }

    get fd() {
        return this._parent.fd ?? -1;
    }

    // For net.Socket, which makes its handle when it connects, and may go
    // through several: what this passes everything to from now on.
    setParent(handle) {
        this._parent = handle ?? new Unconnected();
    }

    // --- the handshake -------------------------------------------------------

    start() {
        if (this.#started || this.#server) {
            return;
        }

        this.#started = true;

        // A socket that was connecting when it was wrapped had no name then.
        this[owner_symbol]?._readNames();

        if (this.#resuming?.servername !== this.#servername) {
            this.#resuming = undefined;
        }

        const resumed = this.#resuming;

        this.#open({
            server: false,
            requestCert: true,
            servername: this.#servername === undefined ? undefined : Buffer.from(this.#servername),
            alpn: this.#alpn
        });

        // A session that cannot be used is not an error. There is a new one.
        if (this.#session && resumed && this.#session.resume(resumed.bytes) !== 0) {
            this.#resuming = undefined;
        }

        this.#schedule();

        if (this.#session) {
            this.#shake();
        }
    }

    #open(options, named) {
        const session = this.#context.open(options, named);

        if (typeof session === 'number') {
            this.#fail(fromMbedtls(session));

            return;
        }

        this.#session = session;

        for (const chunk of this.#early) {
            session.feed(chunk);
        }

        this.#early = [];
    }

    // Goes as far as it can. True when there is nothing left to do.
    #shake() {
        const result = this.#session.handshake();

        // Whatever it was, there may be an alert to say so. But a client's last
        // message says that all is well, and wrap.js has yet to look at the
        // server's certificate. It goes with whatever is sent next.
        if (result !== DONE || this.#server) {
            this.#flush();
        }

        if (result < 0) {
            this.#fail(fromMbedtls(result, this.#session?.alert()));
        }

        return result === DONE;
    }

    #handshakeDone() {
        const { version, resumed } = this.#session.describe();

        this.#established = true;

        if (this.#server) {
            if (this.#requestCert && this.#rejectUnauthorized && !this.hasPeerCertificate()) {
                this.#refuse(version === TLS1_3_VERSION ? CERTIFICATE_REQUIRED : HANDSHAKE_FAILURE,
                    'peer did not return a certificate');

                return;
            }

            const issued = this.#wantsSessions && this.#session.issued();

            if (issued) {
                call(this.onnewsession, this, ...issued.map(asBuffer));
            }
        } else {
            if (this.#wantsOcsp) {
                call(this.onocspresponse, this, null); // the server sent none
            }

            // With TLS 1.3 it comes later, in a message of its own.
            if (version === TLS1_2_VERSION && !resumed) {
                this.#newSession();
            }
        }

        if (this.#session) {
            call(this.onhandshakedone, this);
        }
    }

    #newSession() {
        this.#saved = undefined;

        if (this.#wantsSessions && this.getSession()) {
            call(this.onnewsession, this, Buffer.alloc(0), this.getSession());
        }
    }

    // Ends it ourselves, for a reason mbedTLS knows nothing of.
    #refuse(alert, reason) {
        if (this.#session) {
            this.#session.sendAlert(alert);
            this.#flush();
        } else {
            // Nothing is encrypted yet, so this is all an alert is.
            this.#send([Buffer.from([21, 3, 3, 0, 2, 2, alert])]);
        }

        this.#fail(sslError(reason));
    }

    #fail(err) {
        if (this.#failed) {
            return;
        }

        this.#failed = true;
        this.#early = [];

        // Data was waiting for the handshake, so in Node it is the writing of it
        // that failed. Programs that talk to what may not be a TLS server look
        // for this code.
        if (!this.#server && !this.#established && this.#waiting.some(([buffers]) => buffers)) {
            const failure = Object.assign(new Error(`write EPROTO ${err.message}`), {
                errno: -71,
                code: 'EPROTO',
                syscall: 'write'
            });

            for (const [, callback] of this.#waiting.splice(0)) {
                call(callback, undefined, failure);
            }

            return;
        }

        this[owner_symbol] && call(this.onerror, this, err);
    }

    // --- a server's questions ------------------------------------------------

    #readHello() {
        const first = this.#early.length === 1 ? this.#early[0] : Buffer.concat(this.#early);

        this.#early = [first];
        this.#hello = readClientHello(first);

        if (this.#hello === undefined) {
            return;
        }

        if (this.#hello.mistake) {
            this.#fail(sslError(this.#hello.mistake));

            return;
        }

        this.#started = true;
        this[owner_symbol].servername = this.getServername();
        call(this.onhandshakestart, this, Date.now());

        if (this.#failed) {
            return;
        }

        if (!this.#wantsSessions && !this.#wantsCertCallback) {
            this.clientHelloDone();

            return;
        }

        // Questions for the program can wait for what else there is to read: a
        // client that has gone already needs no answer.
        setImmediate(() => {
            if (this.#failed || this.#ended) {
                return;
            }

            if (this.#wantsSessions) {
                call(this.onclienthello, this, this.#hello);
            } else {
                this.clientHelloDone();
            }
        });
    }

    loadSession(session) {
        if (ArrayBuffer.isView(session)) {
            this.#storedSession = Buffer.from(session.buffer, session.byteOffset, session.byteLength);
        }
    }

    clientHelloDone() {
        if (this.#wantsCertCallback) {
            // OCSPRequest is never true: mbedTLS has no way to send the answer.
            call(this.oncertcb, this, { servername: this.getServername(), OCSPRequest: false });
        } else {
            this.certCbDone();
        }
    }

    certCbDone() {
        if (this.#session || this.#failed || this.#ended) {
            return;
        }

        const context = this.sni_context ?? this.#context;

        if (!(context instanceof SecureContext)) {
            this.#fail(new TypeError('Invalid SNI context'));

            return;
        }

        // What mbedTLS would say is that no cipher will do.
        if (this.#hello.valid && !context.getCertificate() && !this.#context.getCertificate()) {
            this.#refuse(HANDSHAKE_FAILURE,
                this.#hello.versions.includes(TLS1_3_VERSION) && this.#context.supports(TLS1_3_VERSION)
                    ? 'no suitable signature algorithm'
                    : 'no shared cipher');

            return;
        }

        let alpn = this.#alpn;

        if (this.#wantsAlpnCallback && this.#hello.alpn) {
            const offset = this.ALPNCallback(this.#hello.alpn);

            if (offset === undefined) {
                this.#refuse(NO_APPLICATION_PROTOCOL, 'no application protocol');

                return;
            }

            alpn = this.#hello.alpn.subarray(offset, offset + 1 + this.#hello.alpn[offset]);
        }

        this.#open({
            server: true,
            askedFor: this.getServername(),
            requestCert: this.#requestCert,
            cache: this.#wantsSessions,
            stored: this.#storedSession,
            alpn
        }, context);

        this.#schedule();
    }

    // --- going on --------------------------------------------------------------

    // Everything that can call up runs from the event loop. This is how the rest
    // gets there.
    #schedule() {
        if (!this.#scheduled) {
            this.#scheduled = true;
            setImmediate(() => {
                this.#scheduled = false;
                this.#run();
            });
        }
    }

    // What is below has something for us: bytes, the end (null), or an error.
    #below(chunk, err) {
        if (err) {
            this.#end(err);
        } else if (chunk === null) {
            this.#eof = true;
        } else {
            this.#feed(chunk);
        }

        if (this._parent.calledFromAnywhere) {
            this.#schedule();
        } else {
            this.#run();
            __native.afterCallback();
        }
    }

    #feed(chunk) {
        if (this.#failed || this.#ended) {
            return;
        }

        if (this.#session) {
            this.#session.feed(chunk);
        } else {
            this.#early.push(asBuffer(chunk));
        }
    }

    // Data the last owner of the socket had read already.
    receive(chunk) {
        this.#feed(chunk);
        this.#schedule();
    }

    // Listeners called from here can do anything to this, such as writing to it
    // or closing it, so nothing is assumed to be as it was after one.
    #run() {
        if (this.#running) {
            this.#again = true;

            return;
        }

        this.#running = true;

        try {
            do {
                this.#again = false;
                this.#step();
            } while (this.#again);
        } finally {
            this.#running = false;
        }
    }

    #step() {
        if (this.#server && this.#hello === undefined && this.#early.length > 0 && !this.#failed) {
            this.#readHello();
        }

        if (this.#session && !this.#established && !this.#failed && this.#shake()) {
            this.#handshakeDone();

            if (this[owner_symbol]?.destroyed) {
                return;
            }

            for (const [buffers, callback] of this.#session && !this.#failed ? this.#waiting.splice(0) : []) {
                if (buffers) {
                    this.write(buffers, callback);
                } else {
                    this.shutdown(callback);
                }
            }
        }

        while (this.#reading && !this.#ended && this.#readOne());

        if (this.#session) {
            this.#flush(); // what reading led to: an answer to a key update, an alert
        }
    }

    // Delivers one thing to whoever is reading. False if there is nothing.
    #readOne() {
        if (this.#session && this.#established && !this.#failed) {
            const result = this.#session.read();

            if (typeof result !== 'number') {
                if (result.length > 0) {
                    this.#onread(result);
                }

                return true;
            }

            if (result === NEW_SESSION) {
                this.#newSession();

                return true;
            }

            if (result === DONE) {
                this.#end();

                return false;
            }

            if (result !== WANT) {
                // mbedTLS says nothing to the other side about a record it
                // cannot make sense of.
                if (result === INVALID_RECORD) {
                    this.#session.sendAlert(UNEXPECTED_MESSAGE);
                }

                this.#flush();
                this.#fail(fromMbedtls(result, this.#session?.alert()));
            }
        }

        // The other side closed the connection, with or without saying so first.
        // A reader that cares can tell from the length it was promised.
        if (this.#eof) {
            this.#end();
        }

        return false;
    }

    #end(err) {
        if (!this.#ended) {
            this.#ended = true;
            this.#onread?.(err ? undefined : null, err);
        }
    }

    // --- the handle, for net.Socket -------------------------------------------

    startRead(callback) {
        this.#onread = callback;
        this.#reading = true;

        if (!this.#belowReading) {
            this.#belowReading = true;

            // Its last owner may be reading from it, and stays convinced that
            // it is.
            this._parent.stopRead();
            this._parent.startRead((chunk, err) => this.#below(chunk, err));

            if (this._parentWrap) {
                this._parentWrap._reading = true;
            }
        }

        // There may be something decrypted, or ready to be, from before.
        if (this.#established || this.#eof) {
            this.#schedule();
        }
    }

    stopRead() {
        this.#reading = false;

        if (this.#belowReading) {
            this.#belowReading = false;
            this._parent.stopRead();
        }
    }

    write(buffers, callback) {
        if (this.#failed || this.#ended && !this.#session) {
            process.nextTick(callback, sslError('protocol is shutdown'));

            return;
        }

        if (!this.#established) {
            this.#waiting.push([buffers, callback]);
            this.start(); // for a TLSSocket that nobody called connect() for

            return;
        }

        const encrypted = [];

        for (const buffer of buffers) {
            for (let at = 0; at < buffer.length; at += PIECE) {
                const result = this.#session.write(buffer.subarray(at, at + PIECE), this.#fragment);

                if (result !== 0) {
                    process.nextTick(callback, fromMbedtls(result));

                    return;
                }

                encrypted.push(this.#session.take());
            }
        }

        this.#send(encrypted, callback);
    }

    // Passes on what the session has to say to the other side.
    #flush() {
        const bytes = this.#session.take();

        if (bytes) {
            this.#send([bytes]);
        }
    }

    #send(buffers, callback = () => {}) {
        if (this.#held) {
            this.#heldWrites.push([buffers, callback]);
        } else if (buffers.length === 0) {
            process.nextTick(callback);
        } else {
            // Node's never completes inside write(), as a plain socket's can, and
            // programs look at bufferSize to see what they have just written.
            const size = buffers.reduce((sum, each) => sum + each.length, 0);
            let called = false;

            this.writeQueueSize += size;

            try {
                this._parent.write(buffers, err => {
                    this.writeQueueSize -= size;

                    if (called) {
                        callback(err);
                    } else {
                        process.nextTick(callback, err);
                    }
                });
            } catch (err) {
                process.nextTick(callback, err);
            }

            called = true;
        }
    }

    writesIssuedByPrevListenerDone() {
        this.#held = false;

        for (const [buffers, callback] of this.#heldWrites.splice(0)) {
            this.#send(buffers, callback);
        }
    }

    shutdown(callback) {
        // In the middle of a handshake, the other side is told when it is over
        // that nothing follows. One that has not begun may never do so.
        if (!this.#established && !this.#failed && !this.#eof && this.#started) {
            this.#waiting.push([null, callback]);

            return;
        }

        if (this.#session) {
            this.#session.closeNotify();
            this.#flush();
        }

        this._parent.shutdown(callback);
    }

    // close() is in internal/tls/wrap.js, with the methods that only pass on
    // their arguments.

    closeReset(callback) {
        this.destroySSL();

        if (this._parentWrap?._handle === this._parent && this._parent.closeReset) {
            this._parentWrap.once('close', () => callback());
            this._parentWrap.resetAndDestroy();
        } else if (this._parent.closeReset) {
            this._parent.closeReset(callback);
        } else {
            this._parent.close(callback);
        }
    }

    sockname(remote) {
        return this._parent.sockname(remote);
    }

    // Frees the session, with its 40 KB of buffers, at once.
    destroySSL() {
        this.#session?.close();
        this.#session = null;
        this.#failed = true;
        this.#early = [];

        for (const [, callback] of [...this.#waiting.splice(0), ...this.#heldWrites.splice(0)]) {
            process.nextTick(callback, Object.assign(new Error('write ECANCELED'), { code: 'ECANCELED', syscall: 'write' }));
        }
    }

    // --- settings --------------------------------------------------------------

    setVerifyMode(requestCert, rejectUnauthorized) {
        this.#requestCert = requestCert;
        this.#rejectUnauthorized = rejectUnauthorized;
    }

    setServername(name) {
        this.#servername = name;
    }

    // For a server, what the client asked for.
    getServername() {
        return (this.#server ? this.#hello?.servername : this.#servername) ?? false;
    }

    setALPNProtocols(protocolList) {
        this.#alpn = protocolList.length > 0 ? protocolList : undefined;
    }

    getALPNNegotiatedProtocol() {
        return this.#session?.describe().alpn ?? false;
    }

    setKeyCert(context) {
        this.sni_context = context;
    }

    setMaxSendFragment(size) {
        if (size < 512 || size > MAX_FRAGMENT) {
            return 0;
        }

        this.#fragment = size;

        return 1;
    }

    enableSessionCallbacks() {
        this.#wantsSessions = true;
    }

    enableCertCb() {
        this.#wantsCertCallback = true;
    }

    enableALPNCb() {
        this.#wantsAlpnCallback = true;
    }

    requestOCSP() {
        this.#wantsOcsp = true;
    }

    newSessionDone() {}
    setOCSPResponse() {}

    // Debugging aids that mbedTLS has no equivalent of, or only in a debug build.
    // 'keylog' is never emitted (runtime/docs/omissions.md).
    enableTrace() {}
    enableKeylogCallback() {}

    renegotiate() {
        throw new ERR_TLS_RENEGOTIATION_UNSUPPORTED();
    }

    // --- sessions ----------------------------------------------------------------

    setSession(session) {
        this.#resuming = unpackSession(session);
    }

    getSession() {
        if (this.#server || !this.#session || !this.#established) {
            return undefined;
        }

        if (this.#saved === undefined) {
            const bytes = this.#session.saveSession();

            this.#saved = bytes ? packSession(bytes, this.#servername, this.#verifyCode(), this.#peerChain()[0]) : undefined;
        }

        return this.#saved;
    }

    isSessionReused() {
        return this.#session?.describe().resumed ?? false;
    }

    getTLSTicket() {}

    // --- the other side ------------------------------------------------------------

    #peerChain() {
        const chain = this.#session?.peerCertificates() ?? [];

        if (chain.length === 0 && !this.#server && this.#resuming?.certificate && this.isSessionReused()) {
            return [this.#resuming.certificate];
        }

        return chain;
    }

    // Whether to trust it: null, or what is wrong. For a client that resumed a
    // session, what it was when the certificate was there to look at.
    #verifyCode() {
        if (this.#verdict === undefined) {
            this.#verdict = !this.#server && this.isSessionReused()
                ? this.#resuming ? this.#resuming.verdict : 'CERT_UNTRUSTED'
                : verifyCode(this.#session.problems());
        }

        return this.#verdict;
    }

    verifyError() {
        // A client that sent no certificate. Whether it had to is up to wrap.js.
        if (!this.#session || this.#server && !this.hasPeerCertificate()) {
            return undefined;
        }

        const code = this.#verifyCode();

        return code ? verifyError(code) : undefined;
    }

    hasPeerCertificate() {
        return this.#peerChain().length > 0;
    }

    getPeerCertificate(detailed) {
        const chain = this.#peerChain();

        if (chain.length === 0) {
            return undefined;
        }

        // Only here: most connections are over before anyone wants this.
        const { parseCertificate, parseChain } = require('internal/tls/certificate');

        return detailed ? parseChain(chain, der => this.#context.issuersOf(der)) : parseCertificate(chain[0]);
    }

    getCertificate() {
        const der = (this.sni_context ?? this.#context).getCertificate();

        return der && require('internal/tls/certificate').parseCertificate(der);
    }

    getPeerX509Certificate() {
        return this.#peerChain()[0];
    }

    getX509Certificate() {
        return this.#context.getCertificate();
    }

    getCipher() {
        const { name, standardName, version } = findCipher(this.#session?.describe().cipher) ?? {};

        return name && { name, standardName, version };
    }

    getProtocol() {
        return protocols[this.#session?.describe().version] ?? null;
    }

    exportKeyingMaterial(length, label, context) {
        const result = this.#session.exportKeyingMaterial(length, label, context);

        if (typeof result === 'number') {
            throw fromMbedtls(result);
        }

        return asBuffer(result);
    }

    // mbedTLS does not say.
    getEphemeralKeyInfo() {
        return this.#server ? null : {};
    }

    getSharedSigalgs() {
        return [];
    }

    getFinished() {}
    getPeerFinished() {}
}

module.exports = {
    TLSWrap,
    Unconnected,
    wrap: (handle, context, isServer, hasActiveWrite) => new TLSWrap(handle, context, isServer, hasActiveWrite)
};
