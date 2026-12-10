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

Two smaller gaps, found by Node's `child_process` tests and left open because
nothing on the board depends on them:

- **Error strings lack the code.** Node prints `TypeError [ERR_INVALID_ARG_TYPE]:
  …`; ours print `TypeError: …`. `err.code` is set either way, which is what
  programs branch on; only code that matches on the *string* notices.
- **`process.emitWarning` only prints.** There is no `'warning'` event and no
  `--no-deprecation`.

## Simplifications

Present, working, and cheaper than Node's.

| API | What is given up |
|---|---|
| `fs.readv`, `fs.writev` (+`Sync`) | libuv would do these in one syscall; our binding passes one buffer, so these loop. One syscall per buffer instead of one per call. Closing it means a variadic buffer marshaller in C for an API almost nobody calls directly. |
| `fs.opendir` / `Dir` | Node streams entries from an open `DIR*`, so a directory with a million files costs one buffer. Ours reads the whole listing at open and hands it out one at a time. The API is faithful; the memory profile is not. |
| `fs.cp` / `fs.cpSync` | First-party and deliberately small. The common "copy this one file" call and recursive directory copies work, including symlinks and `preserveTimestamps`; the more exotic option interactions are not exhaustively matched. Written rather than vendored because pulling an npm package into the firmware image is a dependency-policy event for something this size. |
| `fs.WriteStream._writev` | Concatenates the corked batch and issues one write, rather than a true vectored write. Same syscall count, one extra copy. |
| `Buffer.allocUnsafe` | Allocates fresh zeroed memory instead of slicing a shared pool. Deliberate on a 64 MB board; not planned to close. |

## Not yet built — revisit

No decision has been made against these; they are queued.

- **Signal events.** `process.on('SIGINT', …)` registers a listener and nothing
  ever calls it: there is no `uv_signal` binding yet. Signals still *arrive* —
  the default action happens, and `child.kill()` and `process.kill()` send
  them — but a program cannot intercept one, so graceful-shutdown handlers do
  not run, and `tty.WriteStream` never emits `'resize'`. This is the most
  likely of the gaps here to matter to real programs.
- **`process.stdout` and `process.stderr` are not streams.** They have `write`,
  `fd`, `isTTY` and an emitter's shape, which is what most code touches, but
  not `columns`, `cork`, or `pipe` semantics. Scheduled with the `node` alias
  in step 5 of [phase2-plan.md](phase2-plan.md).
- **`fs.glob`/`globSync`** (Node 22+). Era code uses the npm `glob` package,
  which runs on this runtime today — it is in the test corpus. Building Node's
  own would duplicate that for nobody.
- **`fs.openAsBlob`**, **`Utf8Stream`**, **`mkdtempDisposableSync`** — modern
  Node surface with no caller in sight.

## How far behind the stream port is

`node:stream` is a port of `readable-stream` v3.6.2, which is not an independent
reimplementation: it is Node's own `lib/internal/streams/` extracted and
republished by the Node streams working group, which is why our streams and
Node's agree exactly on the mechanics that have not changed. Measured against
Node 26 on 2026-09-09, a pushed EOF with no consumer behaves identically on
both — no `'end'` until something reads, `'end'` after `read(0)` or `resume()`,
no early end while data is buffered.

v3.6.2 tracks roughly Node 10–12, though, so the gap is real. What it amounts to:

**One behavioral difference, and it is the one to remember.** `autoDestroy`
defaults to **`false`** here and `true` in Node 26, which changes when a stream
is destroyed and when `'close'` fires. Our own modules are unaffected —
`net.Socket` and the `fs` streams both pass `autoDestroy: true` explicitly — but
a stream a *user* constructs will behave differently from the same code on Node.

**Surface added to Node after v3.6.2**, none of which era code can be reaching
for, listed so nobody has to diff it again:

- Iterator helpers on `Readable.prototype`: `map`, `filter`, `forEach`,
  `toArray`, `some`, `every`, `find`, `reduce`, `drop`, `take`, `flatMap`,
  `iterator`, `compose`.
- State inspection: `readableEnded`, `readableAborted`, `readableDidRead`,
  `readableEncoding`, `readableObjectMode`, `closed`, `errored`.
- Module-level helpers: `compose`, `duplexPair`, `addAbortSignal`, `destroy`,
  `isDisturbed`, `isErrored`, `isReadable`, `isWritable`, `isDestroyed`,
  `getDefaultHighWaterMark`, `setDefaultHighWaterMark`.
- Web-stream interop: `Readable.fromWeb`, `Readable.toWeb`.

Present and working: `pipeline`, `finished`, `stream.promises`, `Readable.from`,
and `Symbol.asyncIterator`. Of the gaps, `autoDestroy` and the state getters are
the only ones a moderately recent package is likely to touch; the rest are
Node 16-and-later conveniences.

**Two defects in the port itself, both fixed locally.** `autoDestroy` is off by
default in v3.6.2, so upstream seldom exercised it; `net.Socket` and the `fs`
streams turn it on, as Node's do, and that exposed two things Node's own test
suite caught as hangs:

- A failed write on an autoDestroy stream raised `'close'` and never `'error'`
  — `onwriteError` marked the error as emitted before handing it to
  `destroy()`, which then declined to emit it. An `EPIPE` on a socket was
  silent.
- `for await` over a half-open `Duplex` never finished, because the async
  iterator waited for the writable side too.

Both carry a "Local modification" comment at the site and a line in the file's
provenance header.

**The trap this replaced.** A `net` bug was first explained as our older streams
diverging from Node's, which was wrong and pointed at the wrong layer. The
streams agreed; the difference was between our `net.js` and Node's. Node's
*module* implementations do work on top of streams that is invisible from the
stream API — `net.Socket` calls `read(0)` on connect and after EOF, and nothing
about the stream contract says so. Expect more of that in `http`, which leans on
streams far harder than `net` does, and measure Node rather than reasoning from
the stream docs.

## A note on build variants

The idea of a **slim build** — one that drops optional weight, with the full
build pulling in more — has come up twice: once for backing an API with a
third-party library, and once for excluding SQLite (~900 KB, currently on by
default). Nothing here needs it yet, and the flash arithmetic says it is not
urgent: the runtime replaces a Node 4 binary of 8,893,391 bytes with one about
2.5 MB smaller, so it *frees* space rather than consuming it. Recorded as the
lever to reach for if that stops being true.
