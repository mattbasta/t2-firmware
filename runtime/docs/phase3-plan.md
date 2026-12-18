# Phase 3 — protocols: plan

Scope and gate come from the strategy document: `http`/`https` on llhttp over
`net`/`tls`, a `crypto` subset, `zlib`, `dgram`, and txiki's web platform surface
wired into the globals. The gate is an era-package corpus — request, mqtt, an
express-class server, a johnny-five exercise — green on the board, and the
compatibility scoreboard published. [phase2-plan.md](phase2-plan.md) records what
this builds on.

## 1. Node's own files, run as they are

`http` is six thousand lines of accumulated behavior that era code depends on by
accident. Writing one from the documentation would miss most of it, so the
modules are Node's. What that needed is the decision recorded here.

Core modules are now handed two more arguments, `primordials` and
`internalBinding`, and can require `internal/*` names that user code cannot see.
That is the whole interface Node's `lib/` files are written against, so most of
them run without edits. `js/node/internal/` holds both kinds of file: harvested
ones, which say so in their header, and small first-party stand-ins for the
internals they lean on. `scripts/harvest-node.py <node-source>` lists how each
harvested file differs from upstream; "verbatim" is the normal answer.

## 2. Streams first

`http` cannot be better than the streams under it, and the readable-stream 3.6.2
port was about ten Node releases behind. Comparing it with Node before starting
found three defects in what had already shipped:

- `socket.destroySoon()` after the last write had gone out never destroyed the
  socket, because `writableFinished` did not exist. A descriptor leak.
- `net.Socket.call(this)` with `util.inherits` produced an object that was never
  initialised. That is how era code subclasses, and how `http.Server` does.
- A destroyed stream still said it was `writable`.

So `stream` and `events` are Node 26.13.1's, and `net.Socket` and `net.Server`
are constructor functions. Node's own tests, before and after:

| Group | Before | After |
| --- | --- | --- |
| `stream*` (259) | 81 | 180 |
| `events`, `event-emitter` (34) | 17 | 26 |
| everything already in the ratchet (698) | 240 | 260 |

Of the stream tests that still fail, about sixty want `stream/iter`, which is
experimental, and most of the rest want modules this phase adds.

It costs something. On the board, `require('net')` takes about 56 ms where it
took 18, and 370 KB more memory.

## 3. `http`

The parser is in C (`src/http.c`) and knows nothing of Node: it takes bytes,
reports spans and header lists through numbered callbacks, and enforces the
limits. `js/node/internal/http_parser.js` turns that into the `HTTPParser` the
harvested `_http_*.js` files expect. Five of those needed small edits,
each noted in its header. The behavior that differs on purpose is in
[omissions.md](omissions.md#http).

Of Node's 415 `http` tests 376 pass and 7 skip themselves. The other 32 want
modules that do not exist here, V8 internals, or `EventTarget` introspection; each
is listed with its reason in `test/node-suite/expected-failures.txt`. They found
real bugs outside `http` as well:

- Ticks and promise jobs queued by a network callback ran after `setImmediate`
  callbacks, where Node always runs them first.
- `console.log` to a pipe whose reader had gone carried on for ever, so
  `node script.js | head` never ended.
- `socket.resetAndDestroy()` and a live `socket.bytesWritten` were missing.

Measured on the board, against the Node it replaces:

| | Node 4.2.1 | This runtime |
| --- | --- | --- |
| `require('http')` | 361 ms | 91 ms |
| resident afterwards | 15.2 MB | 6.2 MB |
| keep-alive round trips, client and server in one process | 104/s | 79/s |

The last row is the cost of an interpreter where Node had a JIT. It is the one to
improve if a real program turns out to need it.

## 4. The test runner can no longer hurt the machine

On 2026-12-17 (UTC) a process left behind by a run of Node's tests grew to 72 GB on the
shared build machine and took it off the network until the kernel killed it. It
came from a build made before section 2 was finished; which test started it was
not established, and six runs of the current build did not reproduce it.
`test/node-suite/run.py` now limits each process to 2 GB, kills whatever a test
leaves running, and says which test it was.

## 5. Memory safety of our C

Done before `https`, because that is where strangers' bytes start to matter. The
rules are in [c-rules.md](c-rules.md), along with why the code stays in C.

- **Ownership.** `src/own.h` has the compiler free what a scope owns, and the
  native layer is rewritten on it. `fs.c` went from 1,258 lines to 835.
  `scripts/c-check.py` finds 96 places in the old code that break the rules.
- **Memory checks.** `scripts/build-sanitized.sh` makes a debug build with ASan
  and UBSan, and CI runs every suite on it. The first attempt at this reported
  nothing wrong and was not checking our own sources, only the libraries. The
  script now fails if any of them is left out.
- **Fuzzing.** `test/fuzz` feeds the HTTP parser mutated input and misbehaving
  callbacks, and checks that a message reads the same however it was split.
- **Stack protection** is on for every build. On the board it costs 97 KB and
  about 3% of HTTP throughput.

What this found, all fixed:

| Bug | How it was reached |
| --- | --- |
| A read wrote into freed memory | `buffer.buffer.transfer()` while `fs.read` was using it |
| A write sent freed memory | the same, with a socket |
| A callback was freed while it ran | replacing a handle's read callback from inside it |
| llhttp read past the end of a constant | `execute()` on a parser from inside its own callback |
| The process aborted | using a handle after closing it |
| With stdout closed, the event loop's own descriptor became number 1 | `node script.js >&-` |
| `exec()` with a timeout waited for what the shell had started | any command that outlives its shell |

The last two are not memory bugs. The sanitized build is a debug build, where
libuv checks its assertions, and slow enough to lose a race the tests had been
winning.

## 6. `https` and `tls`

| | |
| --- | --- |
| `tls.js`, `https.js`, `internal/tls/{common,secure-context,wrap}.js` | Node's own, with the edits noted in each header |
| `internal/tls/{context,handle}.js` | what Node has in C++: `SecureContext` and `TLSWrap` |
| `internal/tls/{ciphers,certificate,client_hello,ssl_error}.js` | OpenSSL's cipher strings, certificates as objects, what a client asks for, and OpenSSL's names for what goes wrong |
| `src/tls.c` | an mbedTLS session: bytes in, bytes out |

The C side never calls JS. A TLS server has to ask the program things half way
through a handshake: which certificate, which protocol, whether it remembers a
session. Node's C++ suspends OpenSSL while it waits for the answers. Here
`client_hello.js` reads the questions before mbedTLS sees a byte, so there is
nothing to suspend and no callback that could free what is running.

mbedTLS checks certificates and does not act on the result. `wrap.js` decides, as
it does in Node, so `rejectUnauthorized: false` means the same.

Of Node's 310 `tls` and `https` tests 190 pass and 6 skip themselves. The largest
group of the rest wants `crypto`, which is next. Many others want something in
[omissions.md](omissions.md#tls-and-https). A few are differences nobody has
looked into; `test/node-suite/expected-failures.txt` has them all.

Bugs found on the way, now fixed:

- **A session ticket was good for more than it should have been.** A client let in
  under one server name, or where no certificate was asked for, could resume that
  session where one was. mbedTLS leaves this to its caller. Every ticket now
  carries a code that ties it to the name and to what was demanded.
- **`addContext(name, …)` undid the server's `minVersion`** for that name.
- **A certificate in `ca` that is not a root was enough** to be trusted. Node wants
  a root, unless `allowPartialTrustChain` is set.
- **A connection stalled** when a TLS 1.3 ticket arrived together with data.
- **`util._extend` was missing**, which old packages use.

One problem only the board could show. Without glibc, mbedTLS reads `/dev/random`,
which on the 3.18 kernel blocks for minutes at a time. The host and qemu run newer
kernels, and every suite passed there. It now reads `/dev/urandom`, after waiting
once for the kernel to say its random numbers are ready.

Measured on the board, with both ends in one process:

| | |
| --- | --- |
| `require('tls')`, then `https` | 76 ms, 64 ms |
| handshake, TLS 1.3, certificate with an EC key / an RSA key | 316 ms / 724 ms |
| resumed with the EC key, TLS 1.3 / TLS 1.2 | 177 ms / 49 ms |
| throughput, ChaCha20 | 2.6 MB/s |
| throughput, AES-128 / AES-256, TLS 1.3 | 0.6 MB/s |
| memory for a connection, both ends | 74 KB |

The first request to a site on the internet took between 0.5 and 0.7 seconds. A
server on the board is better off with an EC key than an RSA one. The binary is
about 160 KB larger.

## 7. Fork patch 0005: no promise jobs inside `dispatchEvent`

txiki ran every waiting promise callback after each `EventTarget` listener. A
browser does that only when no script is running, and here one always is,
because txiki dispatches from JS. So a program that called `abort()` had promise
callbacks run before `abort()` returned. A socket aborted from inside a
synchronous `lookup` lost its `'error'` event that way.

The patch makes `core.drainMicrotasks()` do nothing. It is in C, one function in
`vm.c` and a test, so that txiki's bytecode bundle does not have to be rebuilt.
The fork branch is `t2/v26.6.0+tessel.5`.

The order is now Node's, which never runs promise jobs between the listeners of
one event. It is not a browser's for an event the loop fires, such as a
`WebSocket` message with two listeners. Node's `test-tls-connect-sync-lookup`
passes with it and nothing else in the suite moved. None of txiki's own 380
tests newly fails; the one that asserted the old order is rewritten.

Unlike patches 0002 to 0004, this one changes behavior that upstream chose on
purpose, in its commit `0b582683`. It would need a different shape to be offered
upstream: a dispatch of its own for the polyfills, which does drain.

## 8. `crypto`

| | |
| --- | --- |
| `crypto.js`, `internal/crypto/{hash,random,pbkdf2,hkdf}.js`, `internal/streams/lazy_transform.js` | Node's own, unedited |
| `internal/crypto/binding.js` | what Node has in C++: `Hash`, `Hmac` and the jobs |
| `internal/crypto/{util,keys}.js` | the few helpers those files use, out of Node's 1,300 lines |
| the other ten files in `internal/crypto` | what is not built, each saying so when called |
| `src/crypto.c` | mbedTLS's digests, HMAC, PBKDF2, HKDF and random bytes |

Built: digests, HMAC, random bytes, PBKDF2, HKDF and `timingSafeEqual`.
[omissions.md](omissions.md#crypto) has what is missing. For ciphers and
signatures the global `crypto.subtle`, which is txiki's, already works.

Only PBKDF2 leaves the loop. It goes to libuv's threadpool with copies of the
password and salt, so nothing the program does to its buffers afterwards can
reach it. Everything else is quick enough to do at once.

Of Node's 166 `crypto` tests 12 pass and 12 skip themselves. All but a handful
of the rest stop at something that is not built: a cipher, a signature or a key
object, often in the first lines of a test that goes on to check a digest. Our
own `test/crypto.js` checks the built part against published answers and against
stock Node. Nine `http`, `tls` and `https` tests that were waiting for `crypto`
now pass.

**A bug in the engine, found here and older than this step.** A `Uint8Array` made
without a length follows its buffer when that is resized. quickjs-ng 0.16.0 tells
native code the length such a view began with. After `resize()` to something
smaller, that is past the end of what is allocated. `socket.end(buffer)` sent
32 KB of the heap that way; the sanitized build caught it when a test passed
such a view to a digest. All our C now takes bytes through `t2_bytes`, which
never says more than the buffer holds, and `c-check.py` refuses the engine's
call anywhere else. Upstream has since fixed the engine. txiki's own C calls it
about sixty times. `crypto.subtle`, `crypto.getRandomValues`, `Blob`,
`TextEncoder` and `TextDecoder` were tried with such a view under the sanitizers
and none read past the end; the rest have not been tried.

Other things found on the way, now fixed:

- **A Buffer to hex was a loop in JS**, a millisecond for 64 bytes on the board.
  It is the engine's `toHex()` now, 65 microseconds.
- **`Buffer.from(sharedArrayBuffer, offset, length)` ignored the offset and
  length.**
- **A read wider than its buffer** threw `ERR_OUT_OF_RANGE` where Node throws
  `ERR_BUFFER_OUT_OF_BOUNDS`.
- **`util.deprecate()` of a class** gave a function that was no longer the class:
  `instanceof` failed and statics were gone.
- **`common.expectWarning`** in the Node test shim predated `process.emitWarning`
  and failed every test that used it. One `https` test passes now that it works.
- **A `pbkdf2()` callback that threw** was logged and dropped. It is an uncaught
  exception, as in Node.

`--pending-deprecation` is accepted, because Node's random test needs it.

Measured on the board:

| | |
| --- | --- |
| `require('crypto')` | 77 ms, of which `stream` is 57 |
| MD5 / SHA-1 / SHA-256 / SHA-512 / SHA3-256 | 20 / 13 / 6.7 / 4.6 / 1.6 MB/s |
| `createHash('sha256').update(64 bytes).digest('hex')` | 0.42 ms |
| `crypto.hash('sha256', 64 bytes)` | 0.24 ms |
| `createHmac` the same | 0.6 ms |
| `randomBytes(32)` / `randomUUID()` | 0.3 ms / 0.1 ms |
| `randomBytes` of a megabyte | 223 ms |
| PBKDF2, 10,000 rounds, SHA-1 / SHA-256 / SHA-512 | 0.31 s / 0.34 s / 1.04 s |

A small digest costs far more in JS than in mbedTLS: SHA-256 of 64 bytes is about
twenty microseconds of arithmetic. The interpreter runs a trivial loop at about 3
microseconds a turn on this processor, and Node's `Hash` is a stream object with
several layers to it. `crypto.hash()` skips most of them. A password hashed with
PBKDF2 at today's recommended 600,000 rounds of SHA-256 would take 20 seconds.
The binary is 61 KB larger.

## 9. `zlib`

| | |
| --- | --- |
| `zlib.js` | Node's own, with its Brotli, Zstandard and ZIP exports deleted at the end |
| `internal/zlib/binding.js` | what Node has in C++: the `Zlib` class, the constants, `crc32` |
| `src/zstream.c` | the codec, with no JavaScript in it: miniz's raw deflate, and the zlib and gzip framing, dictionaries, flushes and error policy around it |
| `src/zlib.c` | the class that holds one, and the threadpool |
| `test/fuzz/zlib.c` | the codec against real zlib, both ways |

[omissions.md](omissions.md#zlib) has what is missing and what differs.

**Why the framing is ours.** miniz has a zlib-shaped API, `mz_inflate` and
`mz_deflate`, and txiki uses it. It cannot do what `node:zlib` promises: no
gzip, no dictionary, no `params()`, no stopping exactly at the end of a stream
so that the next gzip member can be read, and no error that says which thing
was wrong. Under it is a raw codec, `tdefl` and `tinfl`, which can be driven to
do all of it. So `zstream.c` writes and checks the headers and trailers itself
and speaks zlib's error codes and, where it can tell, zlib's words.

**One write at a time, on another thread.** `write()` pins both buffers and
goes to libuv's threadpool; `writeSync()` does the same work at once. While a
write is out every other call on that stream throws, as Node's does, and
`close()` waits for it. A buffer that is pinned cannot be detached or
transferred, so nothing the program does meanwhile can move the bytes the
thread is reading. `test/native.js` tries: 2,000 random calls on a pool of
streams, per seed, under the sanitizers.

**Tested against zlib rather than against itself.** `test/zlib.js` is run by
stock Node and by this runtime. Each writes twenty streams into
`zlib-fixtures.json`, and each reads the other's forty. The fuzz target links
the system's zlib, which the runtime itself never does: every input is read by
both, in pieces cut two different ways, and whatever zlib reads this must read
to the same bytes; whatever either writes the other must read back.

**What the fuzzer found**, each now a seed in `test/fuzz/corpus/zlib`:

- A zlib header that names a dictionary, split across two writes, was read as
  a header that does not.
- miniz reads a code that is missing from a block's table as a zero byte that
  cost nothing: 24 MB out of 49 bytes, and no end to it. zlib refuses the
  table.
- The same missing code makes miniz read past the end of the stream when the
  input comes two bytes at a time, and then fail an assertion: in a debug
  build, a way to stop the process with 531 bytes. miniz is now built without
  its assertions, and `zstream.c` checks what the assertion checked.

Upstream's fix for the second, carried over by hand to our copy and tried,
stops it when the input arrives whole and not when it arrives one, two or
three bytes at a time.

Of Node's 89 `zlib` tests 31 pass. 57 are in the baseline: most are about
Brotli, Zstandard or ZIP, and the rest need `node:test`, `async_hooks`,
`stream/web` or `gc()`, or have a Brotli row in a table that is otherwise
deflate. Fourteen of those were run with the Brotli rows taken out, and pass.

Measured on the board, both ends in one process:

| | |
| --- | --- |
| `require('zlib')` | 67 ms |
| gzip, 286 KB of JavaScript, level 1 / 6 / 9 | 3.2 / 0.75 / 0.47 MB/s, to 33% / 26% / 26% |
| gzip, 516 KB of JSON, level 1 / 6 / 9 | 5.4 / 1.1 / 0.46 MB/s, to 14% / 8.9% / 8.6% |
| gunzip | 9 to 12 MB/s |
| `gzipSync` / `gunzipSync` of 1 KB | 2.8 ms / 2.3 ms |
| `crc32` of 400 KB | 5.9 ms |
| memory for a gzip stream, written 1 KB / in full use | 88 KB / 320 KB |
| memory for a gunzip stream | 25 KB to 43 KB |

zlib on the same data makes 25.9% and 9.9% at level 6. A gzip of 400 KB on the
threadpool took 379 ms, and a 10 ms timer ran 36 times meanwhile.

**Tried and not kept: miniz's smaller compressor** (`TDEFL_LESS_MEMORY`). It
takes 170 KB in use rather than 320 KB, and 31 KB rather than 88 KB for a
stream that has only seen a kilobyte. At the default level it was a fifth
slower on the JavaScript and 4% slower on the JSON, with sizes within half a
percent. The board is short of processor before it is short of 150 KB, so the
default stays. It is one compile definition if that changes.

The binary grew by 41 KB, to 6,973 KB.
