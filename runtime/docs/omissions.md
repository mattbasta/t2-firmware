# What this runtime does not implement

Three different things get confused with each other, so they are kept apart here:

- **Omissions** — an API Node has that this runtime does not. These are *present
  as stubs* and throw when called.
- **Simplifications** — an API that exists and works, built the cheap way, with
  something real given up. Calling code cannot tell, but a profiler could.
- **Not yet built** — no decision, just work that has not happened. Listed so it
  is a queue rather than a discovery.

Behavioral divergences in APIs we *do* implement are a fourth thing and live in
[phase1-plan.md §5a](phase1-plan.md), which is where they are recorded as they
are created.

## How an omission behaves

An omitted method exists and throws:

```
Error: fs.watch is not implemented by this runtime: nothing on this device
watches files, and FSWatcher semantics are platform-specific enough that a
half-built one would be worse than none. See runtime/docs/omissions.md.
    at watch (fs.js:...)
    at ...
  code: 'ERR_NOT_IMPLEMENTED'
```

It is a stub rather than an absence because `fs.watch is not a function` sends
the reader looking for a typo in their own code, while this names the thing they
hit and where the reasoning is written down. The stack comes with the throw. The
message is *also* logged to stderr once per method name — not per call — so that
code which swallows the error still leaves a trace.

**The tradeoff, stated plainly:** a stub makes `typeof fs.watch === 'function'`
true, so a library that feature-detects will take the branch it cannot use
instead of its fallback. That is the wrong answer for a library with a fallback
and the right answer for the much more common case of a library that simply
calls the method. If a real package is found taking the bad branch, the fix is
to make that specific stub absent again, not to change the policy.

## Omissions

| API | Why |
|---|---|
| `child_process.fork()` | Needs an IPC channel this runtime has no path to. Nothing on the board uses it, and on a 64 MB device forking a second runtime is not a thing to encourage. A `fork` that silently behaved like `spawn` would be worse than one that says so. |
| `dns.resolve*`, `dns.reverse`, `dns.lookupService`, `dns.Resolver`, `dns.setServers` | These speak the DNS protocol directly, which in Node is the c-ares library; this runtime does not carry one. `dns.lookup` — the system resolver, `/etc/hosts` included, and what `net.connect` uses — is implemented and is what nearly all code means by resolving a name. |
| `fs.lchmod`, `fs.lchmodSync` | Linux has no `lchmod(2)`; Node throws here on this platform too. |
| `fs.watch`, `fs.watchFile`, `fs.unwatchFile`, `fs.promises.watch` | txiki has a watcher to build on, but `FSWatcher` semantics — rename versus change, the `recursive` option, coalescing — are notoriously platform-specific, and the consumers (nodemon, chokidar and friends) run on a development machine, not on the board. A half-built watcher would be worse than none. |

One smaller gap, found by Node's `child_process` tests and left open because
nothing on the board depends on it:

- **Error strings lack the code.** Node prints `TypeError [ERR_INVALID_ARG_TYPE]:
  …`; ours print `TypeError: …`. `err.code` is set either way, which is what
  programs branch on; only code that matches on the *string* notices.

And two things that are command-line rather than API:

- **No REPL.** `node` with no script, on a terminal, prints usage. With a
  script on standard input (`echo '…' | node`, or `node -`) it runs it.
- **Almost no flags.** `-e`, `-p`, `-v`, `-h`, `-`, `--insecure-http-parser`
  (and `--no-`), `--max-http-header-size=`, `--pending-deprecation`,
  `--tls-min-v1.x`, `--tls-max-v1.x` and `--tls-cipher-list=`. Node's other flags
  (`--no-deprecation`, `--require`, `--inspect` and the rest) are rejected as
  bad options rather than silently ignored; the first two have in-program
  equivalents (`process.noDeprecation`, a `require` at the top).

## Simplifications

Present, working, and cheaper than Node's.

| API | What is given up |
|---|---|
| `fs.readv`, `fs.writev` (+`Sync`) | libuv would do these in one syscall; our binding passes one buffer, so these loop. One syscall per buffer instead of one per call. Closing it means a variadic buffer marshaller in C for an API almost nobody calls directly. |
| `fs.opendir` / `Dir` | Node streams entries from an open `DIR*`, so a directory with a million files costs one buffer. Ours reads the whole listing at open and hands it out one at a time. The API is faithful; the memory profile is not. |
| `fs.cp` / `fs.cpSync` | First-party and deliberately small. The common "copy this one file" call and recursive directory copies work, including symlinks and `preserveTimestamps`; the more exotic option interactions are not exhaustively matched. Written rather than vendored because pulling an npm package into the firmware image is a dependency-policy event for something this size. |
| `fs.WriteStream._writev` | Concatenates the corked batch and issues one write, rather than a true vectored write. Same syscall count, one extra copy. |
| `Buffer.allocUnsafe` | Allocates fresh zeroed memory instead of slicing a shared pool. Deliberate on a 64 MB board; not planned to close. |
| `console.table` | Prints the value the way `console.log` would, not as a drawn table. It arrived in Node 10, after the era this runtime targets. |
| `console` colors | None. Node colors `console.log` output on a terminal; this never does. `Console`'s `colorMode` and `inspectOptions` are accepted and ignored. |
| `process.stdout`, `process.stderr` | Real `Writable` streams, and every write is synchronous whatever the destination — a file, a terminal or a pipe. That is Node's behavior on Linux and it is why output written just before `process.exit()` is not lost. They are not `tty.WriteStream` or `net.Socket` instances underneath: on a terminal they carry `columns`, `rows`, `getWindowSize`, the cursor methods and `'resize'`, but `instanceof tty.WriteStream` is false. |

### `net`

- A custom `lookup` may answer with one address, as `(err, address, family)`,
  even when it was asked for all of them. Node reports an invalid address. Code
  written before `autoSelectFamily` does this.

### `ArrayBuffer`

- `transfer()`, `resize()` and transfer lists throw a `TypeError` for a buffer
  that a read or a write is using. Node lets them succeed. QuickJS frees the
  memory at once, and the read would then write into it
  ([`js/pins.js`](../js/pins.js)).

## Not yet built — revisit

No decision has been made against these; they are queued.

- **`process` odds and ends.** `process.title` can be read and assigned but
  does not rename the process; `process.umask()` answers 0 and sets nothing;
  `process.release` has a name and no `lts`. Node's introspection surface —
  `getActiveResourcesInfo`, `resourceUsage`, `report`, `constrainedMemory`,
  `setUncaughtExceptionCaptureCallback` — is absent. `cpuUsage`, `memoryUsage`,
  `uptime`, `hrtime`, `emitWarning` and the `'warning'` event are real.
- **The rest of `node:crypto`**: ciphers, signatures, key agreement and keys as
  objects. mbedTLS has what they need and TLS already uses it; what is missing is
  the part of Node's C++ that sits between. Until then `crypto.subtle` does most
  of it ([Crypto](#crypto) has the list).
- **`fs.glob`/`globSync`** (Node 22+). Era code uses the npm `glob` package,
  which runs on this runtime today — it is in the test corpus. Building Node's
  own would duplicate that for nobody.
- **`fs.openAsBlob`**, **`Utf8Stream`**, **`mkdtempDisposableSync`** — modern
  Node surface with no caller in sight.

## Streams and events

`node:stream` and `node:events` are Node 26.13.1's own files, unedited but for
one import (`runtime/scripts/harvest-node.py` shows the difference). What they
do not do here is what the rest of the runtime lacks:

- **Web-stream interop.** `Readable.toWeb`, `Readable.fromWeb` and the
  `Writable` and `Duplex` equivalents throw the omission error. Web streams
  themselves are global.
- **`stream/iter`, `stream/web`, `stream/consumers`** are not modules here. The
  first is experimental in Node too.
- **`EventTarget` introspection.** `events.getEventListeners(target)`,
  `listenerCount(target)` and `getMaxListeners(target)` know about
  `EventEmitter`s only; the `EventTarget` is txiki's and keeps its listeners to
  itself.
- **Promise jobs never run between the listeners of one event.** That is Node's
  order. A browser runs them there when it fired the event itself, rather than a
  script calling `dispatchEvent()`. txiki ran them in both cases, the second
  included, so a promise callback could run in the middle of the function that
  called `abort()`. Fork patch 0005 stops it.

## HTTP

`node:http` is Node 26.13.1's own JavaScript over the same parser Node uses,
llhttp 9.4.4. Three things differ on purpose, all for the sake of code and
devices from the board's era:

- **Parsing is lenient by default.** Node's is strict. Bare newlines, an odd
  HTTP version, control characters in a header value and conflicting
  `Content-Length` and `Transfer-Encoding` are let through, because small servers
  and old devices send them. What it gives up is protection against request
  smuggling, which needs a proxy in front of the board that reads such a request
  differently. A server that sits behind one should be strict:
  `http.createServer({ insecureHTTPParser: false })`, or
  `node --no-insecure-http-parser` for the whole program. The client takes the
  same option.
- **`res._headers` and `res._headerNames`** can be read and assigned. Node
  removed them in v24; middleware from before `getHeaders()` depends on them.
- **`res.writeHeader`** is still an alias of `writeHead`.

Missing: `perf_hooks` timings, `diagnostics_channel` and trace events (publishing
goes nowhere), `net.BlockList`, and cluster's shared listening sockets.
`http.setGlobalProxyFromEnv` is untried. The `Headers` global is txiki's and
joins repeated `Set-Cookie` values into one, so `res.setHeaders(headers)` sends
one where Node sends several; `res.setHeader('Set-Cookie', [...])` is right.

## TLS and HTTPS

`node:tls` and `node:https` are Node 26.13.1's own JavaScript over mbedTLS 3.6,
where Node has OpenSSL. Errors carry OpenSSL's codes (`ERR_SSL_…`,
`DEPTH_ZERO_SELF_SIGNED_CERT` and so on), because programs compare them.

**The clock has to be right.** A Tessel without a network thinks it is 2016 when
it starts, and refuses current certificates with `CERT_NOT_YET_VALID` until it
has asked a time server.

**The first use of TLS soon after booting may wait.** Keys need random numbers,
and the kernel needs a while after booting to gather enough for them: 75 seconds
on the board this was measured on. The whole program waits, once. Later than that,
nothing waits.

Different on purpose:

- **ChaCha20 comes before AES** in the default ciphers, because it is about four
  times as fast on this processor. `tls.DEFAULT_CIPHERS` says so.

Missing, with an error when asked for:

| | |
|---|---|
| TLS 1.0 and 1.1 | mbedTLS 3 has neither. A `maxVersion` or `secureProtocol` that insists on one throws. A `minVersion` below 1.2 is taken as 1.2. |
| `pfx` | Give `cert` and `key` as PEM. `openssl pkcs12 -in x.pfx -nodes` makes them. |
| Renegotiation | `socket.renegotiate()` fails with `ERR_TLS_RENEGOTIATION_UNSUPPORTED`. |
| Ciphers with RSA or finite-field Diffie-Hellman key exchange, or a pre-shared key | Everything left has forward secrecy. Asking only for these throws `ERR_SSL_NO_CIPHER_MATCH`. |
| Keys encrypted with 3DES | Re-encrypt with AES. |

Missing, and silent about it:

- `'keylog'`, `'OCSPRequest'` and `enableTrace()` never report anything. A client's
  `'OCSPResponse'` is always `null`.
- `getEphemeralKeyInfo()` is `{}`, `getSharedSigalgs()` is `[]`, and
  `getFinished()`, `getPeerFinished()` and `getTLSTicket()` are `undefined`.
- `dhparam` and `pskCallback` have nothing to act on, and `onread` is ignored, as
  it is in `net`.
- `tls.getCACertificates('system')` is empty. Mozilla's list is built in, and
  `NODE_EXTRA_CA_CERTS` adds to it.

Where certificates are judged differently from OpenSSL:

- **Name constraints are not checked.** An authority limited to some names by a
  critical extension is not trusted at all. If the extension is not marked
  critical, the authority is trusted for any name.
- A server cannot use a certificate that is for clients only. OpenSSL sends it
  and leaves the client to object. Here the handshake fails for want of a shared
  cipher.
- With TLS 1.3, a server that asks for client certificates issues no tickets.
  mbedTLS's tickets do not hold the certificate, so a client that resumed could
  not be told from one that had none.

`crypto.X509Certificate` is not built. `getPeerCertificate()` has the same
information.

## Crypto

`node:crypto` is Node 26.13.1's own JavaScript for the part that is built, over
mbedTLS. The rest of the module is there to be asked for and says it is missing.

Built:

| | |
|---|---|
| `createHash`, `hash`, `createHmac`, `getHashes` | MD5, SHA-1, SHA-224 to SHA-512, SHA3-224 to SHA3-512, under any of the names OpenSSL gives them |
| `randomBytes`, `randomFill`, `randomFillSync`, `randomInt`, `randomUUID`, `randomUUIDv7` | from mbedTLS's generator, seeded by the kernel |
| `pbkdf2`, `pbkdf2Sync`, `hkdf`, `hkdfSync` | over any of those digests |
| `timingSafeEqual` | |
| `webcrypto`, `subtle`, `getRandomValues` | the global `crypto`, which is txiki's |

Missing, with an error when called:

| | |
|---|---|
| `createCipheriv`, `createDecipheriv`, `publicEncrypt` and the other three | `crypto.subtle` has AES-GCM, AES-CBC and RSA-OAEP |
| `createSign`, `createVerify`, `sign`, `verify` | `crypto.subtle` has ECDSA and RSA |
| `createECDH`, `createDiffieHellman`, `diffieHellman` | `crypto.subtle` has ECDH |
| `generateKeyPair`, `generateKey` and their `Sync` forms | `crypto.subtle.generateKey` |
| `KeyObject`, `createSecretKey`, `createPublicKey`, `createPrivateKey` | A key is its bytes, or PEM text. `createHmac`, `pbkdf2` and `hkdf` take those. |
| `scrypt`, `argon2`, `encapsulate`, `decapsulate` | mbedTLS has none of them. PBKDF2 is built. |
| `generatePrime`, `checkPrime`, `X509Certificate`, `Certificate`, `createMac` | |

Digests that are not there are refused as Node refuses a name OpenSSL does not
know: RIPEMD-160, SHA-512/224 and SHA-512/256, SHAKE, BLAKE2, SM3 and `md5-sha1`.
`getHashes()` lists only what works.

Different, and silent about it:

- `getCiphers()` and `getCurves()` are empty lists.
- Only `pbkdf2()` works on another thread. `randomBytes`, `randomFill`, `randomInt`
  and `hkdf` with a callback do the work at once and call back afterwards. A
  megabyte of random bytes holds the loop for as long as it takes to make.
- `setFips(true)` throws, `setEngine()` throws as it does in a Node built without
  engines, and `secureHeapUsed()` is all zeroes.

**The first random number soon after booting may wait**, for the same reason and
the same length of time as the first use of TLS above.

## Zlib

`node:zlib` is Node 26.13.1's own `zlib.js` over miniz, the deflate library
that was already in the binary. It is not zlib, and one thing follows from that
everywhere below: **what it writes is not byte for byte what Node writes**. Any
inflater reads it, and it reads what any deflater wrote. A program that
compares compressed bytes with ones made elsewhere, or hashes them, will see a
difference.

Built: `deflate`, `inflate`, `gzip`, `gunzip`, `deflateRaw`, `inflateRaw` and
`unzip`, each as a callback, a `Sync` call, a stream class and a `create`
function; `crc32`, `constants` and `codes`; dictionaries, `flush()`, `params()`,
`reset()`, `maxOutputLength`, `finishFlush`, `chunkSize`, `info`, and gzip files
of several members. The streams compress on libuv's threadpool, so the loop
runs meanwhile.

Missing, and absent rather than stubbed, so that `typeof zlib.brotliCompress`
is how a program finds out:

| | |
|---|---|
| Brotli: `brotliCompress`, `BrotliCompress` and the rest | A second library, which is not in the binary. Nothing of the board's era asks for it. |
| Zstandard: `zstdCompress`, `ZstdCompress` and the rest | Recent Node only, and a third library. |
| ZIP archives: `ZipArchive` and the rest | Recent Node only. The npm packages that read and write ZIP run on `inflateRaw` and `deflateRaw`, which are built. |

Different, and silent about it:

- **`memLevel` is checked and then ignored.** The compressor takes about 320 KB
  when it is in use whatever is asked for, and the inflater 43 KB. Both are
  allocated on the first write, not when the stream is made.
- **A window smaller than 32 KB compresses worse than zlib's.** miniz has one
  window size. For a smaller `windowBits` the compressor is made to forget what
  it has seen every so often, so that what it writes can be read with the
  window the header promises. The header says the size asked for, as zlib's does.
- **`strategy`** `Z_FILTERED`, `Z_RLE` and `Z_FIXED` are miniz's reading of
  them, not zlib's. The output is valid either way.
- **`level` 0 to 9 are miniz's levels**, which do not match zlib's one for one.
  On the two files measured, at 9 the sizes were within a percent of zlib's, at
  3 and 6 the same or up to a tenth smaller, and at 1 a few percent larger.
- **There is no `ZLIB_VERNUM`** in `constants`, and no Brotli or Zstandard
  parameters.

**Reading is more forgiving than zlib's, in two ways that are known.**

- A copy from before the start of the output is read as zeroes. zlib says
  `invalid distance too far back`.
- A corrupt stream is caught, but not always at the same byte, and with fewer
  words for it. Where zlib says `invalid block type`, `invalid stored block
  lengths`, `invalid distance code` and a dozen others, this says `invalid
  compressed data`. `code` and `errno` are zlib's: `Z_DATA_ERROR`, -3. The
  messages for a bad header, a bad checksum, a truncated stream and a
  dictionary are zlib's own words.

A stream whose checksum is right is read to the same bytes as zlib reads it.
What differs is only what is said about a stream that is wrong.

**A defect in miniz, worked around.** A deflate block can declare a table of
codes with a code missing from it. zlib refuses such a table. miniz 3.1.1
builds it, and reads the missing code as a zero byte that used up no input, for
ever: 5 bytes in, unlimited bytes out. Upstream changed this in February 2026
and the copy in txiki is older. That change, put into our copy by hand and
tried, stops it when the input arrives whole and not when it arrives one, two
or three bytes at a time. `zstream.c` refuses a stream that makes output this
way, and one that ends having read past its own end, which is the same defect
seen from the other side. The first is found by ratio, so it is a guard and
not a repair: nothing got past it in 24 minutes of fuzzing against zlib,
and that is all that can be said.

**The global `DecompressionStream` is txiki's, calls miniz directly, and has
no such guard.** Sixty-one bytes given to it took 3 GB in nine seconds on the
build machine, and were still going when they were stopped. Until the web
globals step, do not
give it bytes from somewhere that is not trusted. `node:zlib` is safe to.

## A note on build variants

The idea of a **slim build** — one that drops optional weight, with the full
build pulling in more — has come up twice: once for backing an API with a
third-party library, and once for excluding SQLite (~900 KB, currently on by
default). Nothing here needs it yet, and the flash arithmetic says it is not
urgent: the runtime replaces a Node 4 binary of 8,893,391 bytes with one about
1.9 MB smaller, so it *frees* space rather than consuming it. Recorded as the
lever to reach for if that stops being true.
