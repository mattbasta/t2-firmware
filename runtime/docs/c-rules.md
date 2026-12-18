# Rules for our C

About 5,500 lines of the native code in this runtime are ours; the rest of it is
QuickJS, libuv, mbedTLS and the like. Moving ours to a safer language was
considered in December 2026 and not done. It is mostly a layer between two C
libraries, so most of it would still be outside what the language can check, and
the board's processor is in Rust's least supported tier. What follows is what we
do instead: a few rules, each with something that enforces it.

[`src/own.h`](../src/own.h) has the helpers. `scripts/c-check.py` rejects the
patterns below that can be recognized by reading, and
`runtime/scripts/build-sanitized.sh` builds the runtime so that breaking most of
the others stops the process. CI runs both.

## 1. What a scope owns, the compiler frees

| To hold | Write |
| --- | --- |
| the text of a JS value | `T2_CSTRING(path, ctx, argv[0]);` |
| a JS value you own | `T2_LOCAL(length, ctx, JS_GetPropertyStr(...));` |
| a temporary array | `T2_ARRAY(uv_buf_t, bufs, ctx, count);` |
| a struct with its own parts | `T2_CLEANUP(t2_spawn_strings_end)` on the variable |

Each is freed when the variable goes out of scope, whichever `return` got there.
A free written out before each `return` is how one gets missed, and the one that
gets missed is on an error path no test takes.

To return a `T2_LOCAL`, return `JS_DupValue` of it. To hand a `T2_ARRAY` to
something that outlives the function, say `T2_KEEP(name)` at that point.

## 2. A request has one function that frees it

What has to survive until libuv calls back lives in a struct: `t2_req_t`,
`t2_write_req_t`, `t2_fs_req_t`. Each has one `_free`. Its callback calls it, and
so does the function that made it if libuv never accepted it. Nothing frees the
parts separately.

## 3. Replace before you free

`t2_set(ctx, &slot, value)` and `t2_take(&slot)`, not `JS_FreeValue` followed by
an assignment. Freeing a value can run a finalizer, and a finalizer must not find
a slot that still names what is going away.

## 4. Call JS through `t2_call`

It holds the function for the length of the call. JS can replace a callback from
inside that callback, and without this the function being run is freed while it
runs. `socket._handle.startRead` did exactly that until this was written.

## 5. After JS has run, nothing you knew is certain

Any call that converts an argument, reads a property or calls back can run JS,
and that JS can close the handle, re-enter the same function, or detach the
buffer. So:

- Convert every other argument first and take a pointer into a buffer last.
- Take it with `t2_bytes`, not `JS_GetUint8Array`. For a view that follows a
  resizable buffer the engine reports the length the view began with, and after
  a `resize()` smaller that is past the end of what is allocated. `net` sent
  32 KB of the heap that way. `t2_bytes` never says more than the buffer holds.
- If JS can run while you or libuv still hold that pointer, pin the buffer with
  `t2_pin_bytes`, and `t2_unpin` it when done. Holding a reference is not enough:
  it keeps the object, not its memory.
- A library that is running may not be one you can start again. llhttp keeps its
  place in its struct, so an `execute()` from inside a callback puts that struct
  aside and restores it. See `t2_http_run_inside`.
- Anything that starts work on a handle gets it from `t2_handle_open_of`, which
  refuses one that is closing.

## 6. Sizes are 32 bits on the board

`count * size` wraps there at 4 GB and nowhere else we test. Allocate arrays with
`T2_ARRAY` or `t2_alloc_array`, which check. Compare by subtracting
(`length > limit - offset`), because `offset + length` can wrap. A 64-bit size
from the filesystem is checked against a limit before it becomes a `size_t`.

## 7. No unbounded string functions

`strcpy`, `strcat`, `sprintf`, `gets`, `alloca` and `strncpy` are not used.
`snprintf` with `sizeof`, or a length that is carried along.

## What checks it

- **`scripts/c-check.py`** reads the source for rules 1, 4, 6 and 7.
- **The sanitized build** runs every suite in `test/run.sh`. It is a debug build,
  because a leaked JS value is only noticed by an assertion that release builds
  leave out. The script also checks that each of our source files was really
  instrumented. The first sanitized run of this project was clean because ours
  were not.
- **`test/native.js`** uses the native layer the way nobody should: handles after
  they close, buffers detached mid-read, methods in random order. It also runs
  TLS handshakes with the bytes changed on the way.
- **`test/fuzz`** does the same for the HTTP parser, which is the code that reads
  whatever a stranger sends. See the top of `test/fuzz/http.c` for what an input
  is. `fuzz-http -seconds=60 runtime/test/fuzz/corpus/http` runs it, and
  `FUZZ_VERBOSE=1 fuzz-http crash-…` shows what one input did. When it finds
  something, the input goes into the corpus with the fix.
- **The board build** has stack protection. See `T2_STACK_PROTECTOR` in
  `CMakeLists.txt`.

None of this shows the absence of bugs. The sanitizers see only what the tests
reach, and nothing here covers a library we did not write beyond how we call it.
