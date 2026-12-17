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
