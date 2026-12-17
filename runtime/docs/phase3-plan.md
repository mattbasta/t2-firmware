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

It costs something. On the board, `require('net')` takes about 53 ms where it
took 18, and 370 KB more memory. Revisit once `http` is in and the whole of it
can be measured together.
