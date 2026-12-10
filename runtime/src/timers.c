/*
 * Tessel 2 runtime — timer and immediate primitives.
 *
 * txiki's setTimeout hands back a number and has no way to unref the timer
 * behind it. Node's returns an object — ref(), unref(), hasRef(), refresh() —
 * and `setTimeout(...).unref()` is in a great deal of era code: it is how a
 * library keeps a watchdog without holding the process open. So timers get the
 * same treatment as sockets: a bare libuv handle here, and Node's Timeout and
 * Immediate objects on top of it in runtime/js/timers.js.
 *
 * setImmediate rides a uv_check handle, which is where Node runs it: after the
 * poll phase of the same loop turn. An idle handle is started alongside it for
 * the reason Node starts one — a loop with nothing else to do would otherwise
 * block in poll with immediates still queued.
 *
 * Lifetime follows runtime/src/net.c: an armed timer holds a strong reference
 * to its own wrapper, released when it fires for the last time or is stopped.
 *
 * SPDX-License-Identifier: MIT
 */

#include "t2.h"
#include "tjs.h"

#include <stdlib.h>
#include <uv.h>

#define T2_COUNTOF(x) (sizeof(x) / sizeof((x)[0]))

typedef struct {
    t2_live_t live; /* first, so a t2_live_t* is a t2_timer_t* */
    JSContext *ctx;
    JSValue self;
    JSValue callback;
    uv_timer_t handle;
    int armed;
    int has_ref;
} t2_timer_t;

static JSClassID t2_timer_class_id;

static uv_loop_t *t2_timer_loop(JSContext *ctx) {
    return TJS_GetLoop(TJS_GetRuntime(ctx));
}

static void t2_timer_close_cb(uv_handle_t *handle) {
    /* Plain free, not js_free: at teardown this can run after the engine that
     * js_free would need has gone. */
    free(handle->data);
}

/* Drops the self-reference. That can run the finalizer immediately, so nothing
 * may touch `t` after calling this. */
static void t2_timer_disarm(t2_timer_t *t) {
    if (!t->armed) {
        return;
    }

    t->armed = 0;
    t2_live_remove(&t->live);

    JSValue self = t->self;

    t->self = JS_UNDEFINED;
    JS_FreeValue(t->ctx, self);
}

static void t2_timer_teardown(t2_live_t *live) {
    t2_timer_t *t = (t2_timer_t *) live;

    uv_timer_stop(&t->handle);
    t2_timer_disarm(t);
}

static void t2_timer_cb(uv_timer_t *handle) {
    t2_timer_t *t = handle->data;
    JSContext *ctx = t->ctx;

    /* The callback may stop or restart this very timer, so hold it across. */
    JSValue callback = JS_DupValue(ctx, t->callback);
    JSValue ret = JS_Call(ctx, callback, JS_UNDEFINED, 0, NULL);

    if (JS_IsException(ret)) {
        t2_report_exception(ctx, "a timer callback");
    }

    JS_FreeValue(ctx, ret);
    JS_FreeValue(ctx, callback);

    /* libuv stops a one-shot timer before calling us. If the callback did not
     * restart it, this was its last firing. */
    if (!uv_is_active((uv_handle_t *) handle)) {
        t2_timer_disarm(t);
    }
}

static void t2_timer_finalizer(JSRuntime *rt, JSValue val) {
    t2_timer_t *t = JS_GetOpaque(val, t2_timer_class_id);

    if (!t) {
        return;
    }

    JS_FreeValueRT(rt, t->callback);

    if (!uv_is_closing((uv_handle_t *) &t->handle)) {
        uv_close((uv_handle_t *) &t->handle, t2_timer_close_cb);
    }
}

static void t2_timer_mark(JSRuntime *rt, JSValue val, JS_MarkFunc *mark_func) {
    t2_timer_t *t = JS_GetOpaque(val, t2_timer_class_id);

    if (t) {
        JS_MarkValue(rt, t->callback, mark_func);
    }
}

static JSClassDef t2_timer_class = {
    "T2Timer",
    .finalizer = t2_timer_finalizer,
    .gc_mark = t2_timer_mark,
};

/* timer(callback) -> handle. Not started. */
static JSValue t2_timer_new(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    JSValue obj = JS_NewObjectClass(ctx, t2_timer_class_id);

    if (JS_IsException(obj)) {
        return obj;
    }

    t2_timer_t *t = calloc(1, sizeof(*t));

    if (!t) {
        JS_FreeValue(ctx, obj);

        return JS_ThrowOutOfMemory(ctx);
    }

    t->ctx = ctx;
    t->self = JS_UNDEFINED;
    t->callback = JS_DupValue(ctx, argv[0]);
    t->has_ref = 1;
    t->live.teardown = t2_timer_teardown;

    uv_timer_init(t2_timer_loop(ctx), &t->handle);
    t->handle.data = t;

    JS_SetOpaque(obj, t);

    return obj;
}

/* start(delayMs, repeatMs) — also restarts, which is what refresh() is. */
static JSValue t2_timer_start(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_timer_t *t = JS_GetOpaque2(ctx, this_val, t2_timer_class_id);

    if (!t) {
        return JS_EXCEPTION;
    }

    int64_t delay, repeat;

    if (JS_ToInt64(ctx, &delay, argv[0]) || JS_ToInt64(ctx, &repeat, argv[1])) {
        return JS_EXCEPTION;
    }

    uv_timer_start(&t->handle, t2_timer_cb, (uint64_t) delay, (uint64_t) repeat);

    if (!t->armed) {
        t->armed = 1;
        t->self = JS_DupValue(ctx, this_val);
        t2_live_add(&t->live);
    }

    return JS_UNDEFINED;
}

static JSValue t2_timer_stop(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_timer_t *t = JS_GetOpaque2(ctx, this_val, t2_timer_class_id);

    if (!t) {
        return JS_EXCEPTION;
    }

    uv_timer_stop(&t->handle);
    t2_timer_disarm(t);

    return JS_UNDEFINED;
}

static JSValue t2_timer_set_ref(JSContext *ctx, JSValue this_val, int argc, JSValue *argv, int magic) {
    t2_timer_t *t = JS_GetOpaque2(ctx, this_val, t2_timer_class_id);

    if (!t) {
        return JS_EXCEPTION;
    }

    t->has_ref = magic;

    if (magic) {
        uv_ref((uv_handle_t *) &t->handle);
    } else {
        uv_unref((uv_handle_t *) &t->handle);
    }

    return JS_UNDEFINED;
}

static JSValue t2_timer_has_ref(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_timer_t *t = JS_GetOpaque2(ctx, this_val, t2_timer_class_id);

    if (!t) {
        return JS_EXCEPTION;
    }

    return JS_NewBool(ctx, t->has_ref);
}

static const JSCFunctionListEntry t2_timer_proto[] = {
    JS_CFUNC_DEF("start", 2, t2_timer_start),
    JS_CFUNC_DEF("stop", 0, t2_timer_stop),
    JS_CFUNC_MAGIC_DEF("ref", 0, t2_timer_set_ref, 1),
    JS_CFUNC_MAGIC_DEF("unref", 0, t2_timer_set_ref, 0),
    JS_CFUNC_DEF("hasRef", 0, t2_timer_has_ref),
};

/* --- immediates ------------------------------------------------------------ */

/* One check handle for the whole runtime; the queue itself lives in JS. */
static struct {
    t2_live_t live;
    JSContext *ctx;
    JSValue callback;
    uv_check_t check;
    uv_idle_t idle;
    int initialized;
    int running;
} t2_immediate;

static void t2_immediate_check_cb(uv_check_t *handle) {
    JSContext *ctx = t2_immediate.ctx;
    JSValue callback = JS_DupValue(ctx, t2_immediate.callback);
    JSValue ret = JS_Call(ctx, callback, JS_UNDEFINED, 0, NULL);

    if (JS_IsException(ret)) {
        t2_report_exception(ctx, "an immediate callback");
    }

    JS_FreeValue(ctx, ret);
    JS_FreeValue(ctx, callback);
}

/* Exists only to keep the loop from blocking in poll while immediates wait. */
static void t2_immediate_idle_cb(uv_idle_t *handle) {
}

static void t2_immediate_teardown(t2_live_t *live) {
    if (!t2_immediate.initialized) {
        return;
    }

    t2_immediate.initialized = 0;
    t2_live_remove(&t2_immediate.live);

    JS_FreeValue(t2_immediate.ctx, t2_immediate.callback);
    t2_immediate.callback = JS_UNDEFINED;

    uv_close((uv_handle_t *) &t2_immediate.check, NULL);
    uv_close((uv_handle_t *) &t2_immediate.idle, NULL);
}

/* immediateInit(callback) — called once by the bootstrap. */
static JSValue t2_immediate_init(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    if (t2_immediate.initialized) {
        return JS_UNDEFINED;
    }

    uv_loop_t *loop = t2_timer_loop(ctx);

    t2_immediate.ctx = ctx;
    t2_immediate.callback = JS_DupValue(ctx, argv[0]);
    t2_immediate.live.teardown = t2_immediate_teardown;
    t2_immediate.initialized = 1;
    t2_immediate.running = 0;

    uv_check_init(loop, &t2_immediate.check);
    uv_idle_init(loop, &t2_immediate.idle);
    t2_live_add(&t2_immediate.live);

    return JS_UNDEFINED;
}

/* immediateRun(running, hasRef) — start or stop the pair, and say whether
 * pending immediates should hold the loop open. */
static JSValue t2_immediate_run(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    if (!t2_immediate.initialized) {
        return JS_UNDEFINED;
    }

    int running = JS_ToBool(ctx, argv[0]);
    int has_ref = JS_ToBool(ctx, argv[1]);

    if (running && !t2_immediate.running) {
        uv_check_start(&t2_immediate.check, t2_immediate_check_cb);
        uv_idle_start(&t2_immediate.idle, t2_immediate_idle_cb);
    } else if (!running && t2_immediate.running) {
        uv_check_stop(&t2_immediate.check);
        uv_idle_stop(&t2_immediate.idle);
    }

    t2_immediate.running = running;

    if (has_ref) {
        uv_ref((uv_handle_t *) &t2_immediate.check);
        uv_ref((uv_handle_t *) &t2_immediate.idle);
    } else {
        uv_unref((uv_handle_t *) &t2_immediate.check);
        uv_unref((uv_handle_t *) &t2_immediate.idle);
    }

    return JS_UNDEFINED;
}

void t2_register_timers(JSContext *ctx, JSValue natives) {
    JSRuntime *rt = JS_GetRuntime(ctx);

    JS_NewClassID(rt, &t2_timer_class_id);
    JS_NewClass(rt, t2_timer_class_id, &t2_timer_class);

    JSValue proto = JS_NewObject(ctx);

    JS_SetPropertyFunctionList(ctx, proto, t2_timer_proto, T2_COUNTOF(t2_timer_proto));
    JS_SetClassProto(ctx, t2_timer_class_id, proto);

    JS_SetPropertyStr(ctx, natives, "timer", JS_NewCFunction(ctx, t2_timer_new, "timer", 1));
    JS_SetPropertyStr(ctx, natives, "immediateInit", JS_NewCFunction(ctx, t2_immediate_init, "immediateInit", 1));
    JS_SetPropertyStr(ctx, natives, "immediateRun", JS_NewCFunction(ctx, t2_immediate_run, "immediateRun", 2));
}
