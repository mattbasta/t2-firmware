/*
 * Tessel 2 runtime — first-party declarations.
 *
 * SPDX-License-Identifier: MIT
 */

#ifndef T2_H
#define T2_H

#include "own.h"

#include <quickjs.h>

/* Installs the native primitives the JS bootstrap needs, as a null-prototype
 * object at globalThis.__t2native. The bootstrap captures it and deletes the
 * global, so user code never sees it. */
void t2_register_natives(JSContext *ctx);

/* The filesystem primitives, under __t2native.fs. Split out of natives.c
 * because there are twenty-odd of them; see runtime/src/fs.c. */
void t2_register_fs(JSContext *ctx, JSValue natives);

/* The platform constant table (errno, signals, open flags, file modes), read
 * from the target's own headers. Backs the legacy `constants` core module and,
 * later, os.constants. t2_fill_constants writes into an existing object so the
 * same table can be reused under a different name. See runtime/src/constants.c. */
void t2_fill_constants(JSContext *ctx, JSValue obj);
void t2_register_constants(JSContext *ctx, JSValue natives);

/* Things that hold a libuv handle open and a GC-invisible reference to their
 * own wrapper — armed timers, open sockets. They register here so main() can
 * release them all before the runtime is freed: otherwise a script that ends
 * with an unref'd timer or socket still pending (which is the entire point of
 * unref) leaves handles open and wrappers uncollectable at exit. */
typedef struct t2_live {
    struct t2_live *prev;
    struct t2_live *next;
    void (*teardown)(struct t2_live *);
} t2_live_t;

void t2_live_add(t2_live_t *item);
void t2_live_remove(t2_live_t *item);
void t2_teardown_all(void);

/* Timer and immediate handles behind setTimeout/setInterval/setImmediate. See
 * runtime/src/timers.c. */
void t2_register_timers(JSContext *ctx, JSValue natives);

/* The libuv stream handles behind node:net — pipes and TCP, plus name
 * resolution. See runtime/src/net.c. */
void t2_register_net(JSContext *ctx, JSValue natives);

/* The uv_stream_t behind a net handle, or NULL if the value is not one. For
 * child process stdio, which hands these to uv_spawn. Does not throw. */
struct uv_stream_s;
struct uv_stream_s *t2_net_stream_of(JSValue value);

/* spawn, spawnSync and kill, behind node:child_process. See runtime/src/process.c. */
void t2_register_process(JSContext *ctx, JSValue natives);

/* Machine and system queries behind node:os. See runtime/src/os.c. */
void t2_register_os(JSContext *ctx, JSValue natives);

/* llhttp, behind node:http. See runtime/src/http.c. */
void t2_register_http(JSContext *ctx, JSValue natives);

/* mbedTLS, behind node:tls. See runtime/src/tls.c. */
void t2_register_tls(JSContext *ctx, JSValue natives);

/* Digests, key derivation and random bytes, behind node:crypto. See
 * runtime/src/crypto.c. */
void t2_register_crypto(JSContext *ctx, JSValue natives);

/* Compression streams, behind node:zlib. See runtime/src/zlib.c, and zstream.c
 * for the compressing itself. */
void t2_register_zlib(JSContext *ctx, JSValue natives);

/* Starts mbedTLS's random numbers, waiting first for the kernel to have some.
 * 0, or -1 when there is no source of them. */
int t2_crypto_ready(void);

/* Reports an exception that escaped a callback invoked from inside a libuv
 * callback, where there is nowhere to throw it. */
void t2_report_exception(JSContext *ctx, const char *where);

/* Throws a Node-shaped error for a libuv status: `code`, `errno`, `syscall`,
 * `path`, and Node's own message text, which era code prints as often as it
 * branches on it. The two-path form is for rename/link/symlink/copyfile, whose
 * messages name both ends ("... rename '/a' -> '/b'") and which carry `dest`
 * alongside `path`. */
JSValue t2_throw_uv(JSContext *ctx, int r, const char *syscall, const char *path);
JSValue t2_throw_uv2(JSContext *ctx, int r, const char *syscall, const char *path, const char *dest);

/* The same error as a value rather than a throw: an asynchronous completion
 * hands it to a callback instead of raising it. */
JSValue t2_new_uv_error(JSContext *ctx, int r, const char *syscall, const char *path, const char *dest);

/* One core module, precompiled to QuickJS bytecode. Each entry's bytecode is a
 * *script* whose completion value is the CommonJS wrapper function, so it can be
 * read and called only when something actually requires that module — the
 * kernel bundle is eager, the standard library is not. Generated into
 * runtime/src/bundles/core_modules.c by runtime/scripts/build-js.sh. */
typedef struct {
    const char *name;
    const uint8_t *data;
    uint32_t size;
} t2_builtin_t;

extern const t2_builtin_t t2_core_modules[];

#endif
