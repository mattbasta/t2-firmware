/*
 * Tessel 2 runtime — filesystem primitives.
 *
 * The bindings under node:fs. One table serves both halves of Node's fs: every
 * uv_fs_* call runs synchronously when handed no callback and on the threadpool
 * when handed one, which is the same switch Node itself is built on, and it is
 * why there is one function per operation here rather than two. See
 * runtime/docs/phase2-plan.md §2.
 *
 * Nothing here is a Node API. These are the thin, uniform primitives that
 * runtime/js/node/fs.js builds fs.readFileSync, fs.read and fs.promises.read
 * out of — argument coercion, flag parsing, Stats objects and the error
 * conventions all live in JS, where they are cheaper to get right.
 *
 * SPDX-License-Identifier: MIT
 */

#include "t2.h"
#include "tjs.h"

#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <uv.h>

/* --- one operation ---------------------------------------------------------
 *
 * Every function below takes an optional trailing callback. With one it runs
 * on libuv's threadpool and reports through the callback; without one it runs
 * inline and throws. The dispatch is the presence of a function, and the result
 * shape comes from req->fs_type, which libuv records for us.
 *
 * So each is three lines: T2_FS_OP() decides which, the uv_fs_* call is given
 * op.loop, op.req and op.cb, and t2_fs_finish() turns what it returned into
 * what JS sees. Whatever happens in between, leaving the function releases what
 * the operation holds, except a request libuv has accepted: that one belongs to
 * its callback.
 */

/* An asynchronous request, freed by the callback that completes it. */
typedef struct {
    uv_fs_t req;
    JSContext *ctx;
    JSValue callback;
    /* For a read or a write, the view it was asked for with, which is handed
     * back, and a pin on the memory, which a threadpool thread is using. */
    JSValue buffer;
    t2_pin_t pin;
    int with_types;
} t2_fs_req_t;

typedef struct {
    JSContext *ctx;
    t2_fs_req_t *async; /* NULL when this one is synchronous */
    uv_fs_t sync;
    /* What to hand libuv. */
    uv_loop_t *loop;
    uv_fs_t *req;
    uv_fs_cb cb;
    int with_types;
} t2_fs_op_t;

static uv_loop_t *t2_fs_loop(JSContext *ctx) {
    /* TJS_GetLoop is public as of fork patch 0004; before it, an embedder had
     * no way to reach the loop its own runtime runs on. */
    return TJS_GetLoop(TJS_GetRuntime(ctx));
}

/* libuv records the operation on the request; Node's error messages name it. */
static const char *t2_fs_syscall(uv_fs_type type) {
    switch (type) {
        case UV_FS_OPEN: return "open";
        case UV_FS_CLOSE: return "close";
        case UV_FS_READ: return "read";
        case UV_FS_WRITE: return "write";
        case UV_FS_STAT: return "stat";
        case UV_FS_LSTAT: return "lstat";
        case UV_FS_FSTAT: return "fstat";
        case UV_FS_SCANDIR: return "scandir";
        case UV_FS_UNLINK: return "unlink";
        case UV_FS_RMDIR: return "rmdir";
        case UV_FS_MKDIR: return "mkdir";
        case UV_FS_MKDTEMP: return "mkdtemp";
        case UV_FS_ACCESS: return "access";
        case UV_FS_CHMOD: return "chmod";
        case UV_FS_READLINK: return "readlink";
        case UV_FS_RENAME: return "rename";
        case UV_FS_LINK: return "link";
        case UV_FS_SYMLINK: return "symlink";
        case UV_FS_COPYFILE: return "copyfile";
        case UV_FS_FTRUNCATE: return "ftruncate";
        case UV_FS_FSYNC: return "fsync";
        case UV_FS_FDATASYNC: return "fdatasync";
        case UV_FS_UTIME: return "utime";
        case UV_FS_FUTIME: return "futime";
        case UV_FS_LUTIME: return "lutime";
        case UV_FS_CHOWN: return "chown";
        case UV_FS_FCHOWN: return "fchown";
        case UV_FS_LCHOWN: return "lchown";
        case UV_FS_FCHMOD: return "fchmod";
        case UV_FS_STATFS: return "statfs";
        default: return "fs";
    }
}

static JSValue t2_stat_object(JSContext *ctx, const uv_stat_t *st);
static JSValue t2_statfs_object(JSContext *ctx, const void *statfs);
static JSValue t2_dirent_array(JSContext *ctx, uv_fs_t *req, int with_types);

static void t2_fs_req_free(t2_fs_req_t *fr) {
    JSContext *ctx = fr->ctx;

    JS_FreeValue(ctx, fr->callback);
    JS_FreeValue(ctx, fr->buffer);
    t2_unpin(ctx, &fr->pin);
    uv_fs_req_cleanup(&fr->req);
    js_free(ctx, fr);
}

/* What a finished request has to say, as one value. */
static JSValue t2_fs_result(JSContext *ctx, uv_fs_t *req, int with_types) {
    switch (req->fs_type) {
        case UV_FS_OPEN: return JS_NewInt32(ctx, (int32_t) req->result);
        case UV_FS_READ:
        case UV_FS_WRITE: return JS_NewInt64(ctx, (int64_t) req->result);
        case UV_FS_STAT:
        case UV_FS_LSTAT:
        case UV_FS_FSTAT: return t2_stat_object(ctx, &req->statbuf);
        case UV_FS_SCANDIR: return t2_dirent_array(ctx, req, with_types);
        case UV_FS_READLINK: return JS_NewString(ctx, req->ptr);
        case UV_FS_STATFS: return t2_statfs_object(ctx, req->ptr);
        case UV_FS_MKDTEMP: return JS_NewString(ctx, req->path);
        default: return JS_UNDEFINED;
    }
}

/* Node's callbacks are (err, result), except read/write, which are
 * (err, bytesTransferred, buffer). */
static void t2_fs_async_cb(uv_fs_t *req) {
    t2_fs_req_t *fr = (t2_fs_req_t *) req;
    JSContext *ctx = fr->ctx;
    JSValue args[3] = { JS_NULL, JS_UNDEFINED, JS_UNDEFINED };
    int nargs = 2;

    /* libuv is finished with the memory, and the callback may want to detach it. */
    t2_unpin(ctx, &fr->pin);

    if (req->result < 0) {
        args[0] = t2_new_uv_error(ctx, (int) req->result, t2_fs_syscall(req->fs_type), req->path, NULL);
    } else {
        args[1] = t2_fs_result(ctx, req, fr->with_types);

        if (req->fs_type == UV_FS_READ || req->fs_type == UV_FS_WRITE) {
            args[2] = t2_take(&fr->buffer);
            nargs = 3;
        }
    }

    t2_call(ctx, fr->callback, nargs, args, "an fs callback");
    t2_fs_req_free(fr);
}

static void t2_fs_op_end(t2_fs_op_t *op) {
    if (op->async) {
        t2_fs_req_free(op->async);
    }

    uv_fs_req_cleanup(&op->sync); /* harmless on one that was never used */
}

static int t2_fs_op_begin(JSContext *ctx, t2_fs_op_t *op, JSValue callback) {
    op->ctx = ctx;
    op->req = &op->sync;

    if (!JS_IsFunction(ctx, callback)) {
        return 0;
    }

    t2_fs_req_t *fr = js_mallocz(ctx, sizeof(*fr));

    if (!fr) {
        return -1;
    }

    fr->ctx = ctx;
    fr->callback = JS_DupValue(ctx, callback);
    fr->buffer = JS_UNDEFINED;

    op->async = fr;
    op->loop = t2_fs_loop(ctx);
    op->req = &fr->req;
    op->cb = t2_fs_async_cb;

    return 0;
}

/* Declares `op` for the rest of the function. */
#define T2_FS_OP(op, callback)                                 \
    T2_CLEANUP(t2_fs_op_end) t2_fs_op_t op = { 0 };            \
    if (t2_fs_op_begin(ctx, &op, (callback))) {                \
        return JS_EXCEPTION;                                   \
    }

/* r is what the uv_fs_* call returned. dest is the second path of the calls
 * that take two, or NULL. */
static JSValue t2_fs_finish2(t2_fs_op_t *op, int r, const char *dest) {
    JSContext *ctx = op->ctx;

    if (op->async) {
        /* Negative here means the request never started: out of memory,
         * essentially. Real I/O failures arrive at the callback. */
        if (r < 0) {
            return t2_throw_uv(ctx, r, t2_fs_syscall(op->req->fs_type), NULL);
        }

        op->async->with_types = op->with_types;
        op->async = NULL; /* libuv's now, and then the callback's */

        return JS_UNDEFINED;
    }

    if (r < 0) {
        return t2_throw_uv2(ctx, r, t2_fs_syscall(op->req->fs_type), op->req->path, dest);
    }

    return t2_fs_result(ctx, op->req, op->with_types);
}

static JSValue t2_fs_finish(t2_fs_op_t *op, int r) {
    return t2_fs_finish2(op, r, NULL);
}

/* Most of these take a path first. */
#define T2_FS_PATH(name, value)                                \
    T2_CSTRING(name, ctx, value);                              \
    if (!name) {                                               \
        return JS_EXCEPTION;                                   \
    }

/* A descriptor has to be a number. JS_ToInt32 would turn anything else into 0,
 * and 0 is stdin: an object passed where an fd belonged was read as "read from
 * standard input", which blocks a threadpool thread forever on an idle
 * terminal. fs.js validates before calling; this is the layer that cannot be
 * talked out of it. */
static int t2_fs_get_fd(JSContext *ctx, int32_t *fd, JSValue value) {
    if (!JS_IsNumber(value)) {
        JS_ThrowTypeError(ctx, "file descriptor must be a number");

        return -1;
    }

    return JS_ToInt32(ctx, fd, value);
}

/* --- stat ---------------------------------------------------------------- */

static double t2_timespec_ms(uv_timespec_t ts) {
    return (double) ts.tv_sec * 1000.0 + (double) ts.tv_nsec / 1000000.0;
}

/* A plain object with Node's Stats field names. The class itself — the is*()
 * predicates, the Date mirrors of the *Ms fields — is built in JS: it is pure
 * shaping, and doing it here would mean constructing Dates from C on every
 * stat() the module loader performs. */
static JSValue t2_stat_object(JSContext *ctx, const uv_stat_t *st) {
    JSValue obj = JS_NewObject(ctx);

    JS_SetPropertyStr(ctx, obj, "dev", JS_NewFloat64(ctx, (double) st->st_dev));
    JS_SetPropertyStr(ctx, obj, "mode", JS_NewFloat64(ctx, (double) st->st_mode));
    JS_SetPropertyStr(ctx, obj, "nlink", JS_NewFloat64(ctx, (double) st->st_nlink));
    JS_SetPropertyStr(ctx, obj, "uid", JS_NewFloat64(ctx, (double) st->st_uid));
    JS_SetPropertyStr(ctx, obj, "gid", JS_NewFloat64(ctx, (double) st->st_gid));
    JS_SetPropertyStr(ctx, obj, "rdev", JS_NewFloat64(ctx, (double) st->st_rdev));
    JS_SetPropertyStr(ctx, obj, "blksize", JS_NewFloat64(ctx, (double) st->st_blksize));
    JS_SetPropertyStr(ctx, obj, "ino", JS_NewFloat64(ctx, (double) st->st_ino));
    JS_SetPropertyStr(ctx, obj, "size", JS_NewFloat64(ctx, (double) st->st_size));
    JS_SetPropertyStr(ctx, obj, "blocks", JS_NewFloat64(ctx, (double) st->st_blocks));
    JS_SetPropertyStr(ctx, obj, "atimeMs", JS_NewFloat64(ctx, t2_timespec_ms(st->st_atim)));
    JS_SetPropertyStr(ctx, obj, "mtimeMs", JS_NewFloat64(ctx, t2_timespec_ms(st->st_mtim)));
    JS_SetPropertyStr(ctx, obj, "ctimeMs", JS_NewFloat64(ctx, t2_timespec_ms(st->st_ctim)));
    JS_SetPropertyStr(ctx, obj, "birthtimeMs", JS_NewFloat64(ctx, t2_timespec_ms(st->st_birthtim)));

    return obj;
}

static JSValue t2_fs_stat(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    T2_FS_OP(op, argv[1])

    return t2_fs_finish(&op, uv_fs_stat(op.loop, op.req, path, op.cb));
}

static JSValue t2_fs_lstat(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    T2_FS_OP(op, argv[1])

    return t2_fs_finish(&op, uv_fs_lstat(op.loop, op.req, path, op.cb));
}

static JSValue t2_fs_fstat(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    int32_t fd;

    if (t2_fs_get_fd(ctx, &fd, argv[0])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[1])

    return t2_fs_finish(&op, uv_fs_fstat(op.loop, op.req, fd, op.cb));
}

/* --- open / close / read / write ------------------------------------------ */

static JSValue t2_fs_open(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    int32_t flags, mode;

    if (JS_ToInt32(ctx, &flags, argv[1]) || JS_ToInt32(ctx, &mode, argv[2])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[3])

    return t2_fs_finish(&op, uv_fs_open(op.loop, op.req, path, flags, mode, op.cb));
}

static JSValue t2_fs_close(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    int32_t fd;

    if (t2_fs_get_fd(ctx, &fd, argv[0])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[1])

    return t2_fs_finish(&op, uv_fs_close(op.loop, op.req, fd, op.cb));
}

/* uv_fs_read and uv_fs_write have one signature. */
typedef int (*t2_fs_bytes_fn)(uv_loop_t *, uv_fs_t *, uv_file, const uv_buf_t *, unsigned int, int64_t, uv_fs_cb);

static JSValue t2_fs_bytes(JSContext *ctx, JSValue *argv, t2_fs_bytes_fn fn) {
    int32_t fd;
    int64_t offset, length, position;

    if (t2_fs_get_fd(ctx, &fd, argv[0]) || JS_ToInt64(ctx, &offset, argv[2]) || JS_ToInt64(ctx, &length, argv[3]) ||
        JS_ToInt64(ctx, &position, argv[4])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[5])

    /* Last of the arguments, because converting the others can run JS, and a
     * pointer taken before that may not be good after it. */
    size_t buf_len;
    uint8_t *bytes = JS_GetUint8Array(ctx, &buf_len, argv[1]);

    if (!bytes) {
        return JS_EXCEPTION;
    }

    /* Subtracted rather than added: the sum of two lengths can wrap. */
    if (offset < 0 || length < 0 || (uint64_t) offset > buf_len || (uint64_t) length > buf_len - (uint64_t) offset) {
        return JS_ThrowRangeError(ctx, "offset/length out of range for the given buffer");
    }

    if (op.async) {
        if (t2_pin_bytes(ctx, &op.async->pin, argv[1])) {
            return JS_EXCEPTION;
        }

        op.async->buffer = JS_DupValue(ctx, argv[1]);
    }

    uv_buf_t b = uv_buf_init((char *) bytes + offset, (unsigned int) length);

    return t2_fs_finish(&op, fn(op.loop, op.req, fd, &b, 1, position, op.cb));
}

/* read(fd, buffer, offset, length, position) -> bytesRead
 *
 * position < 0 means "wherever the descriptor is", which is how Node spells
 * null. The buffer is written in place, as Node's is. */
static JSValue t2_fs_read(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    return t2_fs_bytes(ctx, argv, uv_fs_read);
}

/* write(fd, buffer, offset, length, position) -> bytesWritten
 *
 * Bytes only. Node also accepts a string here; fs.js encodes it first, so the
 * encoding table stays in one place rather than being split across the boundary. */
static JSValue t2_fs_write(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    return t2_fs_bytes(ctx, argv, uv_fs_write);
}

/* --- directory entries ---------------------------------------------------- */

/* readdir(path, withTypes) -> [name, ...] | [{ name, type }, ...]
 *
 * One scandir either way. The type comes back from the same syscall that
 * produced the name, so withFileTypes costs nothing extra — which is the point:
 * Node's alternative is a stat() per entry. */
static JSValue t2_dirent_array(JSContext *ctx, uv_fs_t *req, int with_types) {
    JSValue arr = JS_NewArray(ctx);
    uv_dirent_t ent;
    uint32_t i = 0;

    while (uv_fs_scandir_next(req, &ent) != UV_EOF) {
        JSValue item;

        if (with_types) {
            item = JS_NewObject(ctx);
            JS_SetPropertyStr(ctx, item, "name", JS_NewString(ctx, ent.name));
            JS_SetPropertyStr(ctx, item, "type", JS_NewInt32(ctx, ent.type));
        } else {
            item = JS_NewString(ctx, ent.name);
        }

        JS_SetPropertyUint32(ctx, arr, i++, item);
    }

    return arr;
}

static JSValue t2_fs_readdir(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    T2_FS_OP(op, argv[2])
    op.with_types = JS_ToBool(ctx, argv[1]);

    return t2_fs_finish(&op, uv_fs_scandir(op.loop, op.req, path, 0, op.cb));
}

/* --- path operations ------------------------------------------------------ */

static JSValue t2_fs_unlink(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    T2_FS_OP(op, argv[1])

    return t2_fs_finish(&op, uv_fs_unlink(op.loop, op.req, path, op.cb));
}

static JSValue t2_fs_rmdir(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    T2_FS_OP(op, argv[1])

    return t2_fs_finish(&op, uv_fs_rmdir(op.loop, op.req, path, op.cb));
}

static JSValue t2_fs_mkdir(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    int32_t mode;

    if (JS_ToInt32(ctx, &mode, argv[1])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[2])

    return t2_fs_finish(&op, uv_fs_mkdir(op.loop, op.req, path, mode, op.cb));
}

/* access(path, mode, shouldThrow) -> boolean
 *
 * Two callers with opposite needs, one syscall. fs.existsSync asks about paths
 * that are expected not to exist and must not pay for an exception, like
 * pathKind; fs.accessSync must throw, and with the *real* code — EACCES and
 * ENOENT are different answers and era code tells them apart. So the flag picks
 * the behavior and the error is still built where uv_strerror lives. */
static JSValue t2_fs_access(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    int32_t mode;

    if (JS_ToInt32(ctx, &mode, argv[1])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[3])

    int r = uv_fs_access(op.loop, op.req, path, mode, op.cb);

    /* Asynchronously there is no "return false" option: fs.access reports
     * through its callback, so the shouldThrow flag is a synchronous concern. */
    if (op.async || (r < 0 && JS_ToBool(ctx, argv[2]))) {
        return t2_fs_finish(&op, r);
    }

    return JS_NewBool(ctx, r == 0);
}

static JSValue t2_fs_chmod(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    int32_t mode;

    if (JS_ToInt32(ctx, &mode, argv[1])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[2])

    return t2_fs_finish(&op, uv_fs_chmod(op.loop, op.req, path, mode, op.cb));
}

static JSValue t2_fs_readlink(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    T2_FS_OP(op, argv[1])

    return t2_fs_finish(&op, uv_fs_readlink(op.loop, op.req, path, op.cb));
}

static JSValue t2_fs_mkdtemp(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    T2_FS_OP(op, argv[1])

    return t2_fs_finish(&op, uv_fs_mkdtemp(op.loop, op.req, path, op.cb));
}

/* --- two-path operations -------------------------------------------------- */

/* rename, link, symlink and copyfile all take a source and a destination, and
 * Node names both in the error: "ENOENT: ..., rename '/a' -> '/b'". */
typedef int (*t2_two_path_fn)(uv_loop_t *loop, uv_fs_t *req, const char *a, const char *b, int flags, uv_fs_cb cb);

static int t2_call_rename(uv_loop_t *loop, uv_fs_t *req, const char *a, const char *b, int flags, uv_fs_cb cb) {
    (void) flags;
    return uv_fs_rename(loop, req, a, b, cb);
}

static int t2_call_link(uv_loop_t *loop, uv_fs_t *req, const char *a, const char *b, int flags, uv_fs_cb cb) {
    (void) flags;
    return uv_fs_link(loop, req, a, b, cb);
}

static int t2_call_symlink(uv_loop_t *loop, uv_fs_t *req, const char *a, const char *b, int flags, uv_fs_cb cb) {
    return uv_fs_symlink(loop, req, a, b, flags, cb);
}

static int t2_call_copyfile(uv_loop_t *loop, uv_fs_t *req, const char *a, const char *b, int flags, uv_fs_cb cb) {
    return uv_fs_copyfile(loop, req, a, b, flags, cb);
}

static JSValue t2_two_path(JSContext *ctx, JSValue *argv, t2_two_path_fn fn) {
    T2_FS_PATH(a, argv[0])
    T2_FS_PATH(b, argv[1])

    int32_t flags = 0;

    if (JS_ToInt32(ctx, &flags, argv[2])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[3])

    return t2_fs_finish2(&op, fn(op.loop, op.req, a, b, flags, op.cb), b);
}

static JSValue t2_fs_rename(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    return t2_two_path(ctx, argv, t2_call_rename);
}

static JSValue t2_fs_link(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    return t2_two_path(ctx, argv, t2_call_link);
}

static JSValue t2_fs_symlink(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    return t2_two_path(ctx, argv, t2_call_symlink);
}

static JSValue t2_fs_copyfile(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    return t2_two_path(ctx, argv, t2_call_copyfile);
}

/* --- descriptor operations ------------------------------------------------ */

static JSValue t2_fs_ftruncate(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    int32_t fd;
    int64_t len;

    if (t2_fs_get_fd(ctx, &fd, argv[0]) || JS_ToInt64(ctx, &len, argv[1])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[2])

    return t2_fs_finish(&op, uv_fs_ftruncate(op.loop, op.req, fd, len, op.cb));
}

static JSValue t2_fs_fsync(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    int32_t fd;

    if (t2_fs_get_fd(ctx, &fd, argv[0])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[2])

    return t2_fs_finish(&op, JS_ToBool(ctx, argv[1]) ? uv_fs_fdatasync(op.loop, op.req, fd, op.cb)
                                                     : uv_fs_fsync(op.loop, op.req, fd, op.cb));
}

static JSValue t2_fs_utime(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    double atime, mtime;

    if (JS_ToFloat64(ctx, &atime, argv[1]) || JS_ToFloat64(ctx, &mtime, argv[2])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[3])

    return t2_fs_finish(&op, uv_fs_utime(op.loop, op.req, path, atime, mtime, op.cb));
}

/* --- ownership, modes and times on a descriptor --------------------------- */
//
// The family Phase 2 step 1 deliberately deferred: each is the same shape as a
// binding that already exists, and libuv has all of them. Pulled forward because
// Node's own fs tests ask for them by name.

static JSValue t2_fs_chown(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    int32_t uid, gid;

    if (JS_ToInt32(ctx, &uid, argv[1]) || JS_ToInt32(ctx, &gid, argv[2])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[3])

    return t2_fs_finish(&op, uv_fs_chown(op.loop, op.req, path, uid, gid, op.cb));
}

static JSValue t2_fs_lchown(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    int32_t uid, gid;

    if (JS_ToInt32(ctx, &uid, argv[1]) || JS_ToInt32(ctx, &gid, argv[2])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[3])

    return t2_fs_finish(&op, uv_fs_lchown(op.loop, op.req, path, uid, gid, op.cb));
}

static JSValue t2_fs_fchown(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    int32_t fd, uid, gid;

    if (t2_fs_get_fd(ctx, &fd, argv[0]) || JS_ToInt32(ctx, &uid, argv[1]) || JS_ToInt32(ctx, &gid, argv[2])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[3])

    return t2_fs_finish(&op, uv_fs_fchown(op.loop, op.req, fd, uid, gid, op.cb));
}

static JSValue t2_fs_fchmod(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    int32_t fd, mode;

    if (t2_fs_get_fd(ctx, &fd, argv[0]) || JS_ToInt32(ctx, &mode, argv[1])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[2])

    return t2_fs_finish(&op, uv_fs_fchmod(op.loop, op.req, fd, mode, op.cb));
}

static JSValue t2_fs_futime(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    int32_t fd;
    double atime, mtime;

    if (t2_fs_get_fd(ctx, &fd, argv[0]) || JS_ToFloat64(ctx, &atime, argv[1]) || JS_ToFloat64(ctx, &mtime, argv[2])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[3])

    return t2_fs_finish(&op, uv_fs_futime(op.loop, op.req, fd, atime, mtime, op.cb));
}

static JSValue t2_fs_lutime(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    double atime, mtime;

    if (JS_ToFloat64(ctx, &atime, argv[1]) || JS_ToFloat64(ctx, &mtime, argv[2])) {
        return JS_EXCEPTION;
    }

    T2_FS_OP(op, argv[3])

    return t2_fs_finish(&op, uv_fs_lutime(op.loop, op.req, path, atime, mtime, op.cb));
}

/* --- statfs ---------------------------------------------------------------- */

static JSValue t2_statfs_object(JSContext *ctx, const void *raw) {
    const uv_statfs_t *st = raw;
    JSValue obj = JS_NewObject(ctx);

    JS_SetPropertyStr(ctx, obj, "type", JS_NewFloat64(ctx, (double) st->f_type));
    JS_SetPropertyStr(ctx, obj, "bsize", JS_NewFloat64(ctx, (double) st->f_bsize));
    JS_SetPropertyStr(ctx, obj, "blocks", JS_NewFloat64(ctx, (double) st->f_blocks));
    JS_SetPropertyStr(ctx, obj, "bfree", JS_NewFloat64(ctx, (double) st->f_bfree));
    JS_SetPropertyStr(ctx, obj, "bavail", JS_NewFloat64(ctx, (double) st->f_bavail));
    JS_SetPropertyStr(ctx, obj, "files", JS_NewFloat64(ctx, (double) st->f_files));
    JS_SetPropertyStr(ctx, obj, "ffree", JS_NewFloat64(ctx, (double) st->f_ffree));

    return obj;
}

static JSValue t2_fs_statfs(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_FS_PATH(path, argv[0])

    T2_FS_OP(op, argv[1])

    return t2_fs_finish(&op, uv_fs_statfs(op.loop, op.req, path, op.cb));
}

/* --- constants ------------------------------------------------------------ */

/* fs.constants. libuv's UV_FS_O_* are the portable spellings of the open flags;
 * the S_IF* and *_OK values come from the platform headers. Exposed from C
 * because their numeric values are not knowable in JS. */
static JSValue t2_fs_constants(JSContext *ctx) {
    JSValue c = JS_NewObject(ctx);

#define T2_CONST(name, value) JS_SetPropertyStr(ctx, c, name, JS_NewInt32(ctx, (int32_t) (value)))

    T2_CONST("O_RDONLY", UV_FS_O_RDONLY);
    T2_CONST("O_WRONLY", UV_FS_O_WRONLY);
    T2_CONST("O_RDWR", UV_FS_O_RDWR);
    T2_CONST("O_CREAT", UV_FS_O_CREAT);
    T2_CONST("O_EXCL", UV_FS_O_EXCL);
    T2_CONST("O_TRUNC", UV_FS_O_TRUNC);
    T2_CONST("O_APPEND", UV_FS_O_APPEND);
    T2_CONST("O_SYNC", UV_FS_O_SYNC);
    T2_CONST("O_DSYNC", UV_FS_O_DSYNC);
    T2_CONST("O_DIRECTORY", UV_FS_O_DIRECTORY);
    T2_CONST("O_NOFOLLOW", UV_FS_O_NOFOLLOW);
    T2_CONST("O_NONBLOCK", UV_FS_O_NONBLOCK);

    T2_CONST("F_OK", F_OK);
    T2_CONST("R_OK", R_OK);
    T2_CONST("W_OK", W_OK);
    T2_CONST("X_OK", X_OK);

    T2_CONST("S_IFMT", S_IFMT);
    T2_CONST("S_IFREG", S_IFREG);
    T2_CONST("S_IFDIR", S_IFDIR);
    T2_CONST("S_IFCHR", S_IFCHR);
    T2_CONST("S_IFBLK", S_IFBLK);
    T2_CONST("S_IFIFO", S_IFIFO);
    T2_CONST("S_IFLNK", S_IFLNK);
    T2_CONST("S_IFSOCK", S_IFSOCK);

    T2_CONST("COPYFILE_EXCL", UV_FS_COPYFILE_EXCL);
    T2_CONST("COPYFILE_FICLONE", UV_FS_COPYFILE_FICLONE);

    /* uv_dirent_t types, for readdir(withTypes). */
    T2_CONST("UV_DIRENT_UNKNOWN", UV_DIRENT_UNKNOWN);
    T2_CONST("UV_DIRENT_FILE", UV_DIRENT_FILE);
    T2_CONST("UV_DIRENT_DIR", UV_DIRENT_DIR);
    T2_CONST("UV_DIRENT_LINK", UV_DIRENT_LINK);
    T2_CONST("UV_DIRENT_FIFO", UV_DIRENT_FIFO);
    T2_CONST("UV_DIRENT_SOCKET", UV_DIRENT_SOCKET);
    T2_CONST("UV_DIRENT_CHAR", UV_DIRENT_CHAR);
    T2_CONST("UV_DIRENT_BLOCK", UV_DIRENT_BLOCK);

#undef T2_CONST

    return c;
}

void t2_register_fs(JSContext *ctx, JSValue natives) {
    JSValue fs = JS_NewObjectProto(ctx, JS_NULL);

/* The declared arity includes the trailing callback slot. QuickJS pads argv to
 * the declared length with undefined, so a synchronous call still finds a
 * readable (non-function) value where the callback would be. */
#define T2_FN(name, fn, arity) \
    JS_SetPropertyStr(ctx, fs, name, JS_NewCFunction(ctx, fn, name, arity))

    T2_FN("open", t2_fs_open, 4);
    T2_FN("close", t2_fs_close, 2);
    T2_FN("read", t2_fs_read, 6);
    T2_FN("write", t2_fs_write, 6);
    T2_FN("stat", t2_fs_stat, 2);
    T2_FN("lstat", t2_fs_lstat, 2);
    T2_FN("fstat", t2_fs_fstat, 2);
    T2_FN("readdir", t2_fs_readdir, 3);
    T2_FN("unlink", t2_fs_unlink, 2);
    T2_FN("rmdir", t2_fs_rmdir, 2);
    T2_FN("mkdir", t2_fs_mkdir, 3);
    T2_FN("access", t2_fs_access, 4);
    T2_FN("chmod", t2_fs_chmod, 3);
    T2_FN("readlink", t2_fs_readlink, 2);
    T2_FN("mkdtemp", t2_fs_mkdtemp, 2);
    T2_FN("rename", t2_fs_rename, 4);
    T2_FN("link", t2_fs_link, 4);
    T2_FN("symlink", t2_fs_symlink, 4);
    T2_FN("copyfile", t2_fs_copyfile, 4);
    T2_FN("ftruncate", t2_fs_ftruncate, 3);
    T2_FN("fsync", t2_fs_fsync, 3);
    T2_FN("utime", t2_fs_utime, 4);
    T2_FN("chown", t2_fs_chown, 4);
    T2_FN("lchown", t2_fs_lchown, 4);
    T2_FN("fchown", t2_fs_fchown, 4);
    T2_FN("fchmod", t2_fs_fchmod, 3);
    T2_FN("futime", t2_fs_futime, 4);
    T2_FN("lutime", t2_fs_lutime, 4);
    T2_FN("statfs", t2_fs_statfs, 2);

#undef T2_FN

    JS_SetPropertyStr(ctx, fs, "constants", t2_fs_constants(ctx));

    JS_SetPropertyStr(ctx, natives, "fs", fs);
}
