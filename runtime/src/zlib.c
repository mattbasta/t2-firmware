/*
 * Tessel 2 runtime — compression streams, behind node:zlib.
 *
 * The compressing is in zstream.c, which knows nothing of JS. What is here is a
 * stream's lifetime, and getting a write to the threadpool and back: deflate
 * runs at about a megabyte a second on the board, and a response being
 * compressed should not stop the clock for everything else.
 *
 * A write on the threadpool reads and writes the caller's buffers in place, as
 * Node's does, so both are pinned until it comes back. One write at a time for
 * each stream: Node aborts on a second, and this throws.
 *
 * SPDX-License-Identifier: MIT
 */

#include "t2.h"
#include "zstream.h"

#include <tjs.h>
#include <uv.h>

typedef struct {
    t2_zstream_t *z; /* NULL once closed */
    bool busy;       /* a write is with the threadpool, and nothing else may touch z */
    bool closing;    /* close() came while it was */
    /* What the last write left, where JS reads it. */
    size_t avail_in;
    size_t avail_out;
    int code;
    const char *message; /* a constant, or NULL when nothing went wrong */
} t2_zlib_t;

static JSClassID t2_zlib_class_id;

static void t2_zlib_finalizer(JSRuntime *rt, JSValue val) {
    t2_zlib_t *zl = JS_GetOpaque(val, t2_zlib_class_id);

    /* A write in progress holds the object, so one that is being collected has
     * none, unless the engine itself is going. Then the thread may still be in
     * there, and leaking is the safe thing to do with a process that is ending. */
    if (zl && !zl->busy) {
        t2_zstream_free(zl->z);
        js_free_rt(rt, zl);
    }
}

static JSClassDef t2_zlib_class = { "T2Zlib", .finalizer = t2_zlib_finalizer };

/* The stream behind a T2Zlib that can be worked on now, or NULL with an
 * exception pending that says what could not be done to it. Asked for last,
 * after anything that can run JS: that JS can close it. */
static t2_zlib_t *t2_zlib_of(JSContext *ctx, JSValue value, const char *doing) {
    t2_zlib_t *zl = JS_GetOpaque2(ctx, value, t2_zlib_class_id);

    if (!zl) {
        return NULL;
    }

    /* Node's words, where it has some: for a reset. */
    if (zl->busy) {
        JS_ThrowTypeError(ctx, "Cannot %s zlib stream while a write is in progress", doing);

        return NULL;
    }

    if (!zl->z) {
        JS_ThrowTypeError(ctx, "the stream is closed");

        return NULL;
    }

    return zl;
}

/* stream(mode, windowBits, level, strategy, dictionary, rejectGarbageAfterEnd) -> T2Zlib */
static JSValue t2_zlib_stream(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    int32_t mode, window_bits, level, strategy;

    if (JS_ToInt32(ctx, &mode, argv[0]) || JS_ToInt32(ctx, &window_bits, argv[1]) || JS_ToInt32(ctx, &level, argv[2]) ||
        JS_ToInt32(ctx, &strategy, argv[3])) {
        return JS_EXCEPTION;
    }

    bool reject_garbage = JS_ToBool(ctx, argv[5]) > 0;

    T2_LOCAL(obj, ctx, JS_NewObjectClass(ctx, t2_zlib_class_id));

    if (JS_IsException(obj)) {
        return JS_EXCEPTION;
    }

    t2_zlib_t *zl = js_mallocz(ctx, sizeof(*zl));

    if (!zl) {
        return JS_EXCEPTION;
    }

    JS_SetOpaque(obj, zl);

    size_t dictionary_length = 0;
    const uint8_t *dictionary = NULL;

    if (!JS_IsUndefined(argv[4])) {
        dictionary = t2_bytes_of(ctx, argv[4], &dictionary_length);

        if (!dictionary) {
            return JS_EXCEPTION;
        }
    }

    zl->z = t2_zstream_new(mode, window_bits, level, strategy, dictionary, dictionary_length, reject_garbage);

    if (!zl->z) {
        return JS_ThrowRangeError(ctx, "zlib: a parameter is out of range, or there is no memory");
    }

    return JS_DupValue(ctx, obj);
}

/* --- a write ---------------------------------------------------------------------- */

typedef struct {
    uv_work_t req;
    JSContext *ctx;
    t2_zlib_t *zl;
    JSValue handle;
    JSValue callback;
    JSValue in;
    JSValue out;
    t2_pin_t in_pin;
    t2_pin_t out_pin;
    int flush;
    const uint8_t *in_bytes;
    uint8_t *out_bytes;
} t2_zlib_req_t;

static void t2_zlib_req_free(t2_zlib_req_t *zr) {
    JSContext *ctx = zr->ctx;

    t2_unpin(ctx, &zr->in_pin);
    t2_unpin(ctx, &zr->out_pin);
    JS_FreeValue(ctx, zr->handle);
    JS_FreeValue(ctx, zr->callback);
    JS_FreeValue(ctx, zr->in);
    JS_FreeValue(ctx, zr->out);
    js_free(ctx, zr);
}

/* On a threadpool thread. */
static void t2_zlib_work(uv_work_t *req) {
    t2_zlib_req_t *zr = (t2_zlib_req_t *) req;
    t2_zlib_t *zl = zr->zl;

    zl->message = t2_zstream_run(zl->z, zr->flush, zr->in_bytes, &zl->avail_in, zr->out_bytes, &zl->avail_out, &zl->code);
}

/* callback(code) */
static void t2_zlib_after(uv_work_t *req, int status) {
    t2_zlib_req_t *zr = (t2_zlib_req_t *) req;
    t2_zlib_t *zl = zr->zl;
    JSContext *ctx = zr->ctx;

    t2_unpin(ctx, &zr->in_pin);
    t2_unpin(ctx, &zr->out_pin);
    zl->busy = false;

    if (zl->closing) {
        zl->closing = false;
        t2_zstream_free(zl->z);
        zl->z = NULL;
    }

    /* Cancelled means the loop is closing, and there is nobody to tell. */
    if (status == 0) {
        JSValue args[1] = { JS_NewInt32(ctx, zl->code) };

        t2_call(ctx, zr->callback, 1, args, "a zlib callback");
    }

    t2_zlib_req_free(zr);
}

/* Checks that offset and length are inside `size` bytes. Subtracted rather than
 * added: the sum of two lengths can wrap. */
static bool t2_zlib_within(int64_t offset, int64_t length, size_t size) {
    return offset >= 0 && length >= 0 && (uint64_t) offset <= size && (uint64_t) length <= size - (uint64_t) offset;
}

/* write(flush, in, inOffset, inLength, out, outOffset, outLength[, callback]) -> code
 *
 * Without a callback the work is done before it returns. With one it is done on
 * the threadpool, and the callback gets the code. Either way what is left of
 * the input and of the output is then in availIn and availOut, and message says
 * whether the code is an error. */
static JSValue t2_zlib_write(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    int32_t flush;
    int64_t in_offset, in_length, out_offset, out_length;

    if (JS_ToInt32(ctx, &flush, argv[0]) || JS_ToInt64(ctx, &in_offset, argv[2]) || JS_ToInt64(ctx, &in_length, argv[3]) ||
        JS_ToInt64(ctx, &out_offset, argv[5]) || JS_ToInt64(ctx, &out_length, argv[6])) {
        return JS_EXCEPTION;
    }

    /* Nothing from here to the end runs JS, so the stream and the pointers stay
     * as they are found. */
    t2_zlib_t *zl = t2_zlib_of(ctx, this_val, "write to");

    if (!zl) {
        return JS_EXCEPTION;
    }

    bool has_in = !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1]);
    size_t in_size = 0;
    size_t out_size;
    const uint8_t *in_bytes = has_in ? t2_bytes_of(ctx, argv[1], &in_size) : NULL;
    uint8_t *out_bytes = t2_bytes_of(ctx, argv[4], &out_size);

    if ((has_in && !in_bytes) || !out_bytes) {
        return JS_EXCEPTION;
    }

    if (!t2_zlib_within(in_offset, in_length, in_size) || !t2_zlib_within(out_offset, out_length, out_size)) {
        /* With the code Node gives it. The sizes are the buffers' own, and not
         * what their length properties say, which a program can make up. */
        JS_ThrowRangeError(ctx, "The offset and length are out of range for the given buffer");

        JSValue err = JS_GetException(ctx);

        JS_SetPropertyStr(ctx, err, "code", JS_NewString(ctx, "ERR_OUT_OF_RANGE"));

        return JS_Throw(ctx, err);
    }

    /* Here rather than on the thread, so that the thread allocates nothing. If
     * there is no memory the write says so. */
    t2_zstream_prepare(zl->z);

    zl->avail_in = (size_t) in_length;
    zl->avail_out = (size_t) out_length;

    if (!JS_IsFunction(ctx, argv[7])) {
        zl->message = t2_zstream_run(zl->z, flush, has_in ? in_bytes + in_offset : out_bytes, &zl->avail_in,
                                     out_bytes + out_offset, &zl->avail_out, &zl->code);

        return JS_NewInt32(ctx, zl->code);
    }

    t2_zlib_req_t *zr = js_mallocz(ctx, sizeof(*zr));

    if (!zr) {
        return JS_EXCEPTION;
    }

    zr->ctx = ctx;
    zr->zl = zl;
    zr->handle = JS_DupValue(ctx, this_val);
    zr->callback = JS_DupValue(ctx, argv[7]);
    zr->in = JS_DupValue(ctx, argv[1]);
    zr->out = JS_DupValue(ctx, argv[4]);
    zr->flush = flush;
    /* With no input, somewhere that is not NULL to point at and not read. */
    zr->in_bytes = has_in ? in_bytes + in_offset : out_bytes;
    zr->out_bytes = out_bytes + out_offset;

    /* An empty one has no memory to be taken away. */
    if ((in_size && t2_pin_bytes(ctx, &zr->in_pin, argv[1])) || (out_size && t2_pin_bytes(ctx, &zr->out_pin, argv[4]))) {
        t2_zlib_req_free(zr);

        return JS_EXCEPTION;
    }

    zl->busy = true;

    int r = uv_queue_work(TJS_GetLoop(TJS_GetRuntime(ctx)), &zr->req, t2_zlib_work, t2_zlib_after);

    if (r) {
        zl->busy = false;
        t2_zlib_req_free(zr);

        return t2_throw_uv(ctx, r, "uv_queue_work", NULL);
    }

    return JS_UNDEFINED; /* t2_zlib_after frees it */
}

/* params(level, strategy) -> code */
static JSValue t2_zlib_params(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    int32_t level, strategy;

    if (JS_ToInt32(ctx, &level, argv[0]) || JS_ToInt32(ctx, &strategy, argv[1])) {
        return JS_EXCEPTION;
    }

    t2_zlib_t *zl = t2_zlib_of(ctx, this_val, "set the parameters of");

    if (!zl) {
        return JS_EXCEPTION;
    }

    zl->message = t2_zstream_params(zl->z, level, strategy, &zl->code);

    return JS_NewInt32(ctx, zl->code);
}

/* reset() -> code */
static JSValue t2_zlib_reset(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_zlib_t *zl = t2_zlib_of(ctx, this_val, "reset");

    if (!zl) {
        return JS_EXCEPTION;
    }

    zl->message = t2_zstream_reset(zl->z, &zl->code);

    return JS_NewInt32(ctx, zl->code);
}

/* close(). The memory goes now, or when the write that is using it comes back. */
static JSValue t2_zlib_close(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_zlib_t *zl = JS_GetOpaque2(ctx, this_val, t2_zlib_class_id);

    if (!zl) {
        return JS_EXCEPTION;
    }

    if (zl->busy) {
        zl->closing = true;
    } else {
        t2_zstream_free(zl->z);
        zl->z = NULL;
    }

    return JS_UNDEFINED;
}

enum { T2_ZLIB_AVAIL_IN, T2_ZLIB_AVAIL_OUT, T2_ZLIB_MESSAGE };

static JSValue t2_zlib_get(JSContext *ctx, JSValue this_val, int magic) {
    t2_zlib_t *zl = JS_GetOpaque2(ctx, this_val, t2_zlib_class_id);

    if (!zl) {
        return JS_EXCEPTION;
    }

    /* The thread is writing them. */
    if (zl->busy) {
        return JS_ThrowTypeError(ctx, "a write is in progress");
    }

    switch (magic) {
    case T2_ZLIB_AVAIL_IN:
        return JS_NewInt64(ctx, (int64_t) zl->avail_in);
    case T2_ZLIB_AVAIL_OUT:
        return JS_NewInt64(ctx, (int64_t) zl->avail_out);
    default:
        return zl->message ? JS_NewString(ctx, zl->message) : JS_UNDEFINED;
    }
}

/* crc32(bytes, value) -> the CRC-32 of the bytes, carrying on from value */
static JSValue t2_zlib_crc32(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    uint32_t value;

    if (JS_ToUint32(ctx, &value, argv[1])) {
        return JS_EXCEPTION;
    }

    size_t length;
    const uint8_t *bytes = t2_bytes_of(ctx, argv[0], &length);

    if (!bytes) {
        return JS_EXCEPTION;
    }

    return JS_NewUint32(ctx, t2_zstream_crc32(value, bytes, length));
}

static const JSCFunctionListEntry t2_zlib_proto[] = {
    JS_CFUNC_DEF("write", 8, t2_zlib_write),
    JS_CFUNC_DEF("params", 2, t2_zlib_params),
    JS_CFUNC_DEF("reset", 0, t2_zlib_reset),
    JS_CFUNC_DEF("close", 0, t2_zlib_close),
    JS_CGETSET_MAGIC_DEF("availIn", t2_zlib_get, NULL, T2_ZLIB_AVAIL_IN),
    JS_CGETSET_MAGIC_DEF("availOut", t2_zlib_get, NULL, T2_ZLIB_AVAIL_OUT),
    JS_CGETSET_MAGIC_DEF("message", t2_zlib_get, NULL, T2_ZLIB_MESSAGE),
};

static const JSCFunctionListEntry t2_zlib_module[] = {
    JS_CFUNC_DEF("stream", 6, t2_zlib_stream),
    JS_CFUNC_DEF("crc32", 2, t2_zlib_crc32),
};

void t2_register_zlib(JSContext *ctx, JSValue natives) {
    JSRuntime *rt = JS_GetRuntime(ctx);
    JSValue proto = JS_NewObject(ctx);
    JSValue zlib = JS_NewObjectProto(ctx, JS_NULL);

    JS_NewClassID(rt, &t2_zlib_class_id);
    JS_NewClass(rt, t2_zlib_class_id, &t2_zlib_class);
    JS_SetPropertyFunctionList(ctx, proto, t2_zlib_proto, T2_COUNTOF(t2_zlib_proto));
    JS_SetClassProto(ctx, t2_zlib_class_id, proto);

    JS_SetPropertyFunctionList(ctx, zlib, t2_zlib_module, T2_COUNTOF(t2_zlib_module));
    JS_SetPropertyStr(ctx, natives, "zlib", zlib);
}
