/*
 * Tessel 2 runtime — child process primitives.
 *
 * Two of them, and the second is the reason this file exists.
 *
 * spawn() is uv_spawn on the runtime's own loop: a process handle, an exit
 * callback, and stdio wired to pipe handles from runtime/src/net.c so that
 * node:child_process can wrap them as ordinary net.Sockets.
 *
 * spawnSync() has no counterpart anywhere in txiki — its core.exec is execvp(),
 * which replaces the running process, and its spawn is promise-based. But
 * execSync is on the Tessel's reset path (stop spid, drive the SAMD21's reset
 * line, reboot), so it cannot be approximated. It is built the way Node builds
 * it: a private uv_loop_t that exists for one child, run to completion, so the
 * main loop's handles are never touched and nothing else in the program runs
 * while we wait. See runtime/docs/phase2-plan.md §2.
 *
 * SPDX-License-Identifier: MIT
 */

#include "t2.h"
#include "tjs.h"

#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <uv.h>

#define T2_STDIO_MAX 8

/* --- argument marshalling --------------------------------------------------- */

static void t2_free_strings(char **list) {
    if (!list) {
        return;
    }

    for (char **p = list; *p; p++) {
        free(*p);
    }

    free(list);
}

/* A JS array of strings as a NULL-terminated char**. undefined/null gives NULL
 * with no error, which for env means "inherit ours". */
static int t2_string_array(JSContext *ctx, JSValue value, char ***out) {
    *out = NULL;

    if (JS_IsUndefined(value) || JS_IsNull(value)) {
        return 0;
    }

    uint32_t count;
    T2_LOCAL(length, ctx, JS_GetPropertyStr(ctx, value, "length"));

    if (JS_ToUint32(ctx, &count, length)) {
        return -1;
    }

    /* Plain calloc, which checks the multiplication; the + 1 is ours to check. */
    char **list = count < UINT32_MAX ? calloc((size_t) count + 1, sizeof(*list)) : NULL;

    if (!list) {
        JS_ThrowOutOfMemory(ctx);

        return -1;
    }

    /* The caller frees it from here, whatever happens below. */
    *out = list;

    for (uint32_t i = 0; i < count; i++) {
        T2_LOCAL(item, ctx, JS_GetPropertyUint32(ctx, value, i));
        T2_CSTRING(str, ctx, item);

        if (!str) {
            return -1;
        }

        list[i] = strdup(str);

        if (!list[i]) {
            JS_ThrowOutOfMemory(ctx);

            return -1;
        }
    }

    return 0;
}

/* The options both spawn forms share: { file, args, env, cwd, detached, uid, gid }. */
typedef struct {
    JSContext *ctx;
    const char *file;
    const char *cwd;
    char **args;
    char **env;
} t2_spawn_strings_t;

static void t2_spawn_strings_end(t2_spawn_strings_t *s) {
    if (s->file) {
        JS_FreeCString(s->ctx, s->file);
    }

    if (s->cwd) {
        JS_FreeCString(s->ctx, s->cwd);
    }

    t2_free_strings(s->args);
    t2_free_strings(s->env);
}

/* An id as an option: -1 for one that is not there. */
static int t2_spawn_id(JSContext *ctx, JSValue opts, const char *name, int32_t *id) {
    T2_LOCAL(v, ctx, JS_GetPropertyStr(ctx, opts, name));

    return JS_IsNumber(v) ? JS_ToInt32(ctx, id, v) : -1;
}

static int t2_spawn_options(JSContext *ctx, JSValue opts, uv_process_options_t *options, t2_spawn_strings_t *strings) {
    T2_LOCAL(file, ctx, JS_GetPropertyStr(ctx, opts, "file"));
    T2_LOCAL(args, ctx, JS_GetPropertyStr(ctx, opts, "args"));
    T2_LOCAL(env, ctx, JS_GetPropertyStr(ctx, opts, "env"));
    T2_LOCAL(cwd, ctx, JS_GetPropertyStr(ctx, opts, "cwd"));
    T2_LOCAL(detached, ctx, JS_GetPropertyStr(ctx, opts, "detached"));

    strings->file = JS_ToCString(ctx, file); /* t2_spawn_strings_end frees these */

    if (!strings->file || t2_string_array(ctx, args, &strings->args) || t2_string_array(ctx, env, &strings->env)) {
        return -1;
    }

    if (JS_IsString(cwd)) {
        strings->cwd = JS_ToCString(ctx, cwd);

        if (!strings->cwd) {
            return -1;
        }
    }

    options->file = strings->file;
    options->args = strings->args;
    options->env = strings->env;
    options->cwd = strings->cwd;

    if (JS_ToBool(ctx, detached)) {
        options->flags |= UV_PROCESS_DETACHED;
    }

    int32_t id;

    if (t2_spawn_id(ctx, opts, "uid", &id) == 0) {
        options->flags |= UV_PROCESS_SETUID;
        options->uid = (uv_uid_t) id;
    }

    if (t2_spawn_id(ctx, opts, "gid", &id) == 0) {
        options->flags |= UV_PROCESS_SETGID;
        options->gid = (uv_gid_t) id;
    }

    return 0;
}

/* --- spawn (asynchronous) --------------------------------------------------- */

typedef struct {
    t2_live_t live; /* first */
    JSContext *ctx;
    JSValue self;
    JSValue on_exit;
    uv_process_t handle;
    int started; /* uv_spawn was called, so the handle must be closed */
    int running;
} t2_proc_t;

static JSClassID t2_proc_class_id;

static void t2_proc_close_cb(uv_handle_t *handle) {
    free(handle->data);
}

/* Drops the self-reference; may run the finalizer, so `p` is dead afterwards. */
static void t2_proc_release(t2_proc_t *p) {
    if (!p->running) {
        return;
    }

    p->running = 0;
    t2_live_remove(&p->live);

    JS_FreeValue(p->ctx, t2_take(&p->self));
}

static void t2_proc_teardown(t2_live_t *live) {
    /* The child outlives us; we only stop watching it. */
    t2_proc_release((t2_proc_t *) live);
}

static void t2_proc_exit_cb(uv_process_t *handle, int64_t exit_status, int term_signal) {
    t2_proc_t *p = handle->data;
    JSContext *ctx = p->ctx;
    JSValue args[2] = { JS_NewInt64(ctx, exit_status), JS_NewInt32(ctx, term_signal) };

    /* `p` outlives this: only the line after it lets go of the handle. */
    t2_call(ctx, p->on_exit, 2, args, "a child process exit callback");
    t2_proc_release(p);
}

static void t2_proc_finalizer(JSRuntime *rt, JSValue val) {
    t2_proc_t *p = JS_GetOpaque(val, t2_proc_class_id);

    if (!p) {
        return;
    }

    JS_FreeValueRT(rt, p->on_exit);

    if (p->started) {
        if (!uv_is_closing((uv_handle_t *) &p->handle)) {
            uv_close((uv_handle_t *) &p->handle, t2_proc_close_cb);
        }
    } else {
        free(p);
    }
}

static void t2_proc_mark(JSRuntime *rt, JSValue val, JS_MarkFunc *mark_func) {
    t2_proc_t *p = JS_GetOpaque(val, t2_proc_class_id);

    if (p) {
        JS_MarkValue(rt, p->on_exit, mark_func);
    }
}

static JSClassDef t2_proc_class = {
    "T2Process",
    .finalizer = t2_proc_finalizer,
    .gc_mark = t2_proc_mark,
};

/* spawn(options, onExit) -> process handle
 *
 * options.stdio is an array, one entry per child descriptor: null to ignore
 * it, a number to hand the child that descriptor of ours, or a pipe handle
 * from the net binding to connect one to. */
static JSValue t2_proc_spawn(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    uv_process_options_t options;
    uv_stdio_container_t stdio[T2_STDIO_MAX];
    T2_CLEANUP(t2_spawn_strings_end) t2_spawn_strings_t strings = { ctx };

    memset(&options, 0, sizeof(options));

    if (t2_spawn_options(ctx, argv[0], &options, &strings)) {
        return JS_EXCEPTION;
    }

    /* Held to the end: the entries are handles libuv is about to be given. */
    T2_LOCAL(stdio_list, ctx, JS_GetPropertyStr(ctx, argv[0], "stdio"));
    T2_LOCAL(length, ctx, JS_GetPropertyStr(ctx, stdio_list, "length"));
    uint32_t count = 0;

    if (JS_ToUint32(ctx, &count, length)) {
        return JS_EXCEPTION;
    }

    if (count > T2_STDIO_MAX) {
        return t2_throw_uv(ctx, UV_EINVAL, "spawn", strings.file);
    }

    for (uint32_t i = 0; i < count; i++) {
        T2_LOCAL(item, ctx, JS_GetPropertyUint32(ctx, stdio_list, i));
        uv_stream_t *stream = t2_net_stream_of(item);

        if (stream) {
            /* Named from the child's side: it reads descriptor 0 and writes
             * the rest. Anything past stderr may go either way. */
            stdio[i].flags = UV_CREATE_PIPE |
                (i == 0 ? UV_READABLE_PIPE : i <= 2 ? UV_WRITABLE_PIPE : UV_READABLE_PIPE | UV_WRITABLE_PIPE);
            stdio[i].data.stream = stream;
        } else if (JS_IsNumber(item)) {
            int32_t fd = 0;

            JS_ToInt32(ctx, &fd, item);
            stdio[i].flags = UV_INHERIT_FD;
            stdio[i].data.fd = fd;
        } else {
            stdio[i].flags = UV_IGNORE;
        }
    }

    options.stdio = stdio;
    options.stdio_count = (int) count;
    options.exit_cb = t2_proc_exit_cb;

    T2_LOCAL(obj, ctx, JS_NewObjectClass(ctx, t2_proc_class_id));

    if (JS_IsException(obj)) {
        return JS_EXCEPTION;
    }

    t2_proc_t *p = calloc(1, sizeof(*p));

    if (!p) {
        return JS_ThrowOutOfMemory(ctx);
    }

    p->ctx = ctx;
    p->self = JS_UNDEFINED;
    p->on_exit = JS_DupValue(ctx, argv[1]);
    p->live.teardown = t2_proc_teardown;
    p->handle.data = p;
    JS_SetOpaque(obj, p); /* the object's finalizer frees it from here */

    p->started = 1;

    int r = uv_spawn(TJS_GetLoop(TJS_GetRuntime(ctx)), &p->handle, &options);

    if (r != 0) {
        /* The finalizer closes the handle, which libuv requires even when
         * the spawn failed. */
        return t2_throw_uv(ctx, r, "spawn", strings.file);
    }

    p->running = 1;
    p->self = JS_DupValue(ctx, obj);
    t2_live_add(&p->live);

    JS_SetPropertyStr(ctx, obj, "pid", JS_NewInt32(ctx, p->handle.pid));

    return JS_DupValue(ctx, obj);
}

/* handle.kill(signum) -> 0 or a negative errno, so JS can tell "already gone"
 * (which is not an error worth throwing) from a real failure. */
static JSValue t2_proc_kill(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_proc_t *p = JS_GetOpaque2(ctx, this_val, t2_proc_class_id);

    if (!p) {
        return JS_EXCEPTION;
    }

    int32_t signum;

    if (JS_ToInt32(ctx, &signum, argv[0])) {
        return JS_EXCEPTION;
    }

    return JS_NewInt32(ctx, uv_process_kill(&p->handle, signum));
}

static JSValue t2_proc_set_ref(JSContext *ctx, JSValue this_val, int argc, JSValue *argv, int magic) {
    t2_proc_t *p = JS_GetOpaque2(ctx, this_val, t2_proc_class_id);

    if (!p) {
        return JS_EXCEPTION;
    }

    if (magic) {
        uv_ref((uv_handle_t *) &p->handle);
    } else {
        uv_unref((uv_handle_t *) &p->handle);
    }

    return JS_UNDEFINED;
}

/* kill(pid, signum) -> 0 or a negative errno. For process.kill. */
static JSValue t2_kill(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    int32_t pid, signum;

    if (JS_ToInt32(ctx, &pid, argv[0]) || JS_ToInt32(ctx, &signum, argv[1])) {
        return JS_EXCEPTION;
    }

    return JS_NewInt32(ctx, uv_kill(pid, signum));
}

/* --- signals ------------------------------------------------------------------ */

typedef struct {
    t2_live_t live; /* first */
    JSContext *ctx;
    JSValue self;
    JSValue callback;
    uv_signal_t handle;
    int watching;
} t2_signal_t;

static JSClassID t2_signal_class_id;

static void t2_signal_close_cb(uv_handle_t *handle) {
    free(handle->data);
}

/* Drops the self-reference; may run the finalizer, so `w` is dead afterwards. */
static void t2_signal_release(t2_signal_t *w) {
    if (!w->watching) {
        return;
    }

    w->watching = 0;
    uv_signal_stop(&w->handle);
    t2_live_remove(&w->live);

    JS_FreeValue(w->ctx, t2_take(&w->self));
}

static void t2_signal_teardown(t2_live_t *live) {
    t2_signal_release((t2_signal_t *) live);
}

static void t2_signal_cb(uv_signal_t *handle, int signum) {
    t2_signal_t *w = handle->data;
    JSValue arg = JS_NewInt32(w->ctx, signum);

    t2_call(w->ctx, w->callback, 1, &arg, "a signal handler");
}

static void t2_signal_finalizer(JSRuntime *rt, JSValue val) {
    t2_signal_t *w = JS_GetOpaque(val, t2_signal_class_id);

    if (!w) {
        return;
    }

    JS_FreeValueRT(rt, w->callback);

    if (!uv_is_closing((uv_handle_t *) &w->handle)) {
        uv_close((uv_handle_t *) &w->handle, t2_signal_close_cb);
    }
}

static void t2_signal_mark(JSRuntime *rt, JSValue val, JS_MarkFunc *mark_func) {
    t2_signal_t *w = JS_GetOpaque(val, t2_signal_class_id);

    if (w) {
        JS_MarkValue(rt, w->callback, mark_func);
    }
}

static JSClassDef t2_signal_class = {
    "T2Signal",
    .finalizer = t2_signal_finalizer,
    .gc_mark = t2_signal_mark,
};

/* signalWatch(signum, callback) -> watcher
 *
 * Replaces the signal's default action with a call into JS for as long as the
 * watcher lives. Unref'd, as Node's are: wanting to hear about SIGINT is not a
 * reason for a program to stay alive. Throws for a signal that cannot be caught
 * (SIGKILL, SIGSTOP), which is libuv's EINVAL. */
static JSValue t2_signal_watch(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    int32_t signum;

    if (JS_ToInt32(ctx, &signum, argv[0])) {
        return JS_EXCEPTION;
    }

    T2_LOCAL(obj, ctx, JS_NewObjectClass(ctx, t2_signal_class_id));

    if (JS_IsException(obj)) {
        return JS_EXCEPTION;
    }

    t2_signal_t *w = calloc(1, sizeof(*w));

    if (!w) {
        return JS_ThrowOutOfMemory(ctx);
    }

    w->ctx = ctx;
    w->self = JS_UNDEFINED;
    w->callback = JS_DupValue(ctx, argv[1]);
    w->live.teardown = t2_signal_teardown;

    uv_signal_init(TJS_GetLoop(TJS_GetRuntime(ctx)), &w->handle);
    w->handle.data = w;
    JS_SetOpaque(obj, w);

    int r = uv_signal_start(&w->handle, t2_signal_cb, signum);

    if (r != 0) {
        /* The finalizer closes the handle. */
        return t2_throw_uv(ctx, r, "uv_signal_start", NULL);
    }

    uv_unref((uv_handle_t *) &w->handle);

    w->watching = 1;
    w->self = JS_DupValue(ctx, obj);
    t2_live_add(&w->live);

    return JS_DupValue(ctx, obj);
}

/* watcher.stop() — the signal goes back to its default action. */
static JSValue t2_signal_stop(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_signal_t *w = JS_GetOpaque2(ctx, this_val, t2_signal_class_id);

    if (!w) {
        return JS_EXCEPTION;
    }

    t2_signal_release(w);

    return JS_UNDEFINED;
}

static const JSCFunctionListEntry t2_signal_proto[] = {
    JS_CFUNC_DEF("stop", 0, t2_signal_stop),
};

/* ids() -> { uid, gid, euid, egid }, for process.getuid() and friends. */
static JSValue t2_ids(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    JSValue obj = JS_NewObject(ctx);

    JS_SetPropertyStr(ctx, obj, "uid", JS_NewInt64(ctx, getuid()));
    JS_SetPropertyStr(ctx, obj, "gid", JS_NewInt64(ctx, getgid()));
    JS_SetPropertyStr(ctx, obj, "euid", JS_NewInt64(ctx, geteuid()));
    JS_SetPropertyStr(ctx, obj, "egid", JS_NewInt64(ctx, getegid()));

    return obj;
}

/* rusage() -> { user, system, maxRss }
 *
 * CPU time in microseconds and peak resident set in bytes — uv_getrusage, which
 * is what process.cpuUsage() is made of. */
static JSValue t2_rusage(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    uv_rusage_t ru;
    int r = uv_getrusage(&ru);

    if (r != 0) {
        return t2_throw_uv(ctx, r, "uv_getrusage", NULL);
    }

    JSValue obj = JS_NewObject(ctx);

    JS_SetPropertyStr(ctx, obj, "user",
                      JS_NewInt64(ctx, (int64_t) ru.ru_utime.tv_sec * 1000000 + ru.ru_utime.tv_usec));
    JS_SetPropertyStr(ctx, obj, "system",
                      JS_NewInt64(ctx, (int64_t) ru.ru_stime.tv_sec * 1000000 + ru.ru_stime.tv_usec));
    JS_SetPropertyStr(ctx, obj, "maxRss", JS_NewInt64(ctx, (int64_t) ru.ru_maxrss * 1024));

    return obj;
}

static const JSCFunctionListEntry t2_proc_proto[] = {
    JS_CFUNC_DEF("kill", 1, t2_proc_kill),
    JS_CFUNC_MAGIC_DEF("ref", 0, t2_proc_set_ref, 1),
    JS_CFUNC_MAGIC_DEF("unref", 0, t2_proc_set_ref, 0),
};

/* --- spawnSync --------------------------------------------------------------- */

struct t2_sync;

typedef struct {
    uv_pipe_t pipe;
    struct t2_sync *owner;
    int open;
    char *buf;
    size_t len;
    size_t cap;
    uv_write_t write_req;
} t2_sync_pipe_t;

typedef struct t2_sync {
    uv_loop_t loop;
    uv_process_t proc;
    uv_timer_t timer;
    t2_sync_pipe_t pipes[3];
    int proc_open;
    int timer_open;
    int64_t exit_status;
    int term_signal;
    int error; /* a libuv status: spawn failure, ETIMEDOUT, ENOBUFS */
    int kill_signal;
    double max_buffer;
} t2_sync_t;

static void t2_sync_end(t2_sync_t **slot) {
    t2_sync_t *s = *slot;

    if (s) {
        for (int i = 0; i < 3; i++) {
            free(s->pipes[i].buf);
        }

        free(s);
    }
}

static void t2_sync_pipe_closed(uv_handle_t *handle) {
    ((t2_sync_pipe_t *) handle->data)->open = 0;
}

static void t2_sync_close_pipe(t2_sync_pipe_t *p) {
    if (p->open && !uv_is_closing((uv_handle_t *) &p->pipe)) {
        uv_close((uv_handle_t *) &p->pipe, t2_sync_pipe_closed);
    }
}

static void t2_sync_kill(t2_sync_t *s, int error) {
    if (!s->error) {
        s->error = error;
    }

    /* Stop listening as well as killing. The child may have children of its
     * own holding these pipes open — `sh -c "sleep 5"` leaves sleep behind —
     * and waiting for them would turn a 50 ms timeout into a five-second
     * block of the whole program. Node closes them here for the same reason. */
    for (int i = 0; i < 3; i++) {
        t2_sync_close_pipe(&s->pipes[i]);
    }

    if (s->proc_open) {
        uv_process_kill(&s->proc, s->kill_signal);
    }
}

static void t2_sync_alloc_cb(uv_handle_t *handle, size_t suggested, uv_buf_t *buf) {
    t2_sync_pipe_t *p = handle->data;

    /* Read straight into the tail of the accumulating buffer. */
    if (p->cap - p->len < suggested) {
        size_t cap = p->cap ? p->cap * 2 : 65536;

        while (cap - p->len < suggested) {
            cap *= 2;
        }

        char *grown = realloc(p->buf, cap);

        if (!grown) {
            buf->base = NULL;
            buf->len = 0;

            return;
        }

        p->buf = grown;
        p->cap = cap;
    }

    buf->base = p->buf + p->len;
    buf->len = p->cap - p->len;
}

static void t2_sync_read_cb(uv_stream_t *stream, ssize_t nread, const uv_buf_t *buf) {
    t2_sync_pipe_t *p = stream->data;

    if (nread > 0) {
        p->len += (size_t) nread;

        if (p->owner->max_buffer > 0 && (double) p->len > p->owner->max_buffer) {
            t2_sync_kill(p->owner, UV_ENOBUFS);
        }
    } else if (nread < 0) {
        /* EOF or an error: either way this stream is finished. */
        t2_sync_close_pipe(p);
    }
}

static void t2_sync_write_cb(uv_write_t *req, int status) {
    /* Closing our end is what tells the child its input is complete. */
    t2_sync_close_pipe(req->data);
}

static void t2_sync_proc_closed(uv_handle_t *handle) {
    ((t2_sync_t *) handle->data)->proc_open = 0;
}

static void t2_sync_timer_closed(uv_handle_t *handle) {
    ((t2_sync_t *) handle->data)->timer_open = 0;
}

static void t2_sync_exit_cb(uv_process_t *proc, int64_t exit_status, int term_signal) {
    t2_sync_t *s = proc->data;

    s->exit_status = exit_status;
    s->term_signal = term_signal;

    uv_close((uv_handle_t *) proc, t2_sync_proc_closed);

    if (s->timer_open && !uv_is_closing((uv_handle_t *) &s->timer)) {
        uv_close((uv_handle_t *) &s->timer, t2_sync_timer_closed);
    }
}

static void t2_sync_timer_cb(uv_timer_t *timer) {
    t2_sync_kill(timer->data, UV_ETIMEDOUT);
}

/* spawnSync(options) -> { pid, status, signal, stdout, stderr, error }
 *
 * options.stdio is three entries: 'pipe' to capture (or, for stdin, to feed
 * options.input), a number to inherit that descriptor, anything else to
 * ignore. Blocks until the child has exited *and* its output pipes have
 * closed — the same condition Node waits for. */
static JSValue t2_proc_spawn_sync(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    uv_process_options_t options;
    uv_stdio_container_t stdio[3];
    T2_CLEANUP(t2_spawn_strings_end) t2_spawn_strings_t strings = { ctx };
    T2_CLEANUP(t2_sync_end) t2_sync_t *s = calloc(1, sizeof(*s));

    if (!s) {
        return JS_ThrowOutOfMemory(ctx);
    }

    memset(&options, 0, sizeof(options));

    if (t2_spawn_options(ctx, argv[0], &options, &strings)) {
        return JS_EXCEPTION;
    }

    double timeout = 0;
    int32_t kill_signal = SIGTERM;
    T2_LOCAL(v_timeout, ctx, JS_GetPropertyStr(ctx, argv[0], "timeout"));
    T2_LOCAL(v_max_buffer, ctx, JS_GetPropertyStr(ctx, argv[0], "maxBuffer"));
    T2_LOCAL(v_kill_signal, ctx, JS_GetPropertyStr(ctx, argv[0], "killSignal"));
    T2_LOCAL(stdio_list, ctx, JS_GetPropertyStr(ctx, argv[0], "stdio"));

    if (JS_ToFloat64(ctx, &timeout, v_timeout) || JS_ToFloat64(ctx, &s->max_buffer, v_max_buffer) ||
        (JS_IsNumber(v_kill_signal) && JS_ToInt32(ctx, &kill_signal, v_kill_signal))) {
        return JS_EXCEPTION;
    }

    s->kill_signal = kill_signal;

    /* Held until the write completes. Nothing pins it: no JS runs before this
     * function returns. */
    T2_LOCAL(input, ctx, JS_GetPropertyStr(ctx, argv[0], "input"));
    size_t input_len = 0;
    uint8_t *input_bytes = NULL;

    if (!JS_IsUndefined(input) && !JS_IsNull(input)) {
        input_bytes = JS_GetUint8Array(ctx, &input_len, input);

        if (!input_bytes) {
            return JS_EXCEPTION;
        }
    }

    int r = uv_loop_init(&s->loop);

    if (r != 0) {
        return t2_throw_uv(ctx, r, "spawnSync", strings.file);
    }

    for (int i = 0; i < 3; i++) {
        T2_LOCAL(item, ctx, JS_GetPropertyUint32(ctx, stdio_list, i));

        s->pipes[i].owner = s;

        if (JS_IsString(item)) {
            uv_pipe_init(&s->loop, &s->pipes[i].pipe, 0);
            s->pipes[i].pipe.data = &s->pipes[i];
            s->pipes[i].open = 1;
            stdio[i].flags = UV_CREATE_PIPE | (i == 0 ? UV_READABLE_PIPE : UV_WRITABLE_PIPE);
            stdio[i].data.stream = (uv_stream_t *) &s->pipes[i].pipe;
        } else if (JS_IsNumber(item)) {
            int32_t fd = 0;

            JS_ToInt32(ctx, &fd, item);
            stdio[i].flags = UV_INHERIT_FD;
            stdio[i].data.fd = fd;
        } else {
            stdio[i].flags = UV_IGNORE;
        }
    }

    options.stdio = stdio;
    options.stdio_count = 3;
    options.exit_cb = t2_sync_exit_cb;

    s->proc.data = s;
    s->exit_status = -1;

    r = uv_spawn(&s->loop, &s->proc, &options);
    int pid = 0;

    s->proc_open = 1;

    if (r != 0) {
        /* A failed spawn still leaves a handle to close, and pipes with it. */
        s->error = r;
        uv_close((uv_handle_t *) &s->proc, t2_sync_proc_closed);

        for (int i = 0; i < 3; i++) {
            t2_sync_close_pipe(&s->pipes[i]);
        }
    } else {
        pid = s->proc.pid;

        if (s->pipes[0].open) {
            if (input_bytes && input_len > 0) {
                uv_buf_t b = uv_buf_init((char *) input_bytes, (unsigned int) input_len);

                s->pipes[0].write_req.data = &s->pipes[0];

                if (uv_write(&s->pipes[0].write_req, (uv_stream_t *) &s->pipes[0].pipe, &b, 1, t2_sync_write_cb) != 0) {
                    t2_sync_close_pipe(&s->pipes[0]);
                }
            } else {
                /* No input: the child sees end-of-file at once. */
                t2_sync_close_pipe(&s->pipes[0]);
            }
        }

        for (int i = 1; i < 3; i++) {
            if (s->pipes[i].open) {
                uv_read_start((uv_stream_t *) &s->pipes[i].pipe, t2_sync_alloc_cb, t2_sync_read_cb);
            }
        }

        if (timeout > 0) {
            uv_timer_init(&s->loop, &s->timer);
            s->timer.data = s;
            s->timer_open = 1;
            uv_timer_start(&s->timer, t2_sync_timer_cb, timeout < INT32_MAX ? (uint64_t) timeout : INT32_MAX, 0);
        }
    }

    /* Everything else in the program stands still here, by design. */
    uv_run(&s->loop, UV_RUN_DEFAULT);
    uv_loop_close(&s->loop);

    JSValue result = JS_NewObject(ctx);

    JS_SetPropertyStr(ctx, result, "pid", JS_NewInt32(ctx, pid));
    JS_SetPropertyStr(ctx, result, "status",
                      s->term_signal || r != 0 ? JS_NULL : JS_NewInt64(ctx, s->exit_status));
    JS_SetPropertyStr(ctx, result, "signal", s->term_signal ? JS_NewInt32(ctx, s->term_signal) : JS_NULL);
    JS_SetPropertyStr(ctx, result, "error", s->error ? JS_NewString(ctx, uv_err_name(s->error)) : JS_NULL);
    JS_SetPropertyStr(ctx, result, "errno", JS_NewInt32(ctx, s->error));

    for (int i = 1; i < 3; i++) {
        JSValue bytes = JS_NewUint8ArrayCopy(ctx, (const uint8_t *) (s->pipes[i].buf ? s->pipes[i].buf : ""),
                                             s->pipes[i].len);

        JS_SetPropertyStr(ctx, result, i == 1 ? "stdout" : "stderr", bytes);
    }

    return result;
}

void t2_register_process(JSContext *ctx, JSValue natives) {
    JSRuntime *rt = JS_GetRuntime(ctx);

    JS_NewClassID(rt, &t2_proc_class_id);
    JS_NewClass(rt, t2_proc_class_id, &t2_proc_class);

    JSValue proto = JS_NewObject(ctx);

    JS_SetPropertyFunctionList(ctx, proto, t2_proc_proto, T2_COUNTOF(t2_proc_proto));
    JS_SetClassProto(ctx, t2_proc_class_id, proto);

    JS_NewClassID(rt, &t2_signal_class_id);
    JS_NewClass(rt, t2_signal_class_id, &t2_signal_class);

    JSValue signal_proto = JS_NewObject(ctx);

    JS_SetPropertyFunctionList(ctx, signal_proto, t2_signal_proto, T2_COUNTOF(t2_signal_proto));
    JS_SetClassProto(ctx, t2_signal_class_id, signal_proto);

    JSValue process = JS_NewObjectProto(ctx, JS_NULL);

    JS_SetPropertyStr(ctx, process, "spawn", JS_NewCFunction(ctx, t2_proc_spawn, "spawn", 2));
    JS_SetPropertyStr(ctx, process, "spawnSync", JS_NewCFunction(ctx, t2_proc_spawn_sync, "spawnSync", 1));
    JS_SetPropertyStr(ctx, process, "kill", JS_NewCFunction(ctx, t2_kill, "kill", 2));
    JS_SetPropertyStr(ctx, process, "ids", JS_NewCFunction(ctx, t2_ids, "ids", 0));
    JS_SetPropertyStr(ctx, process, "rusage", JS_NewCFunction(ctx, t2_rusage, "rusage", 0));
    JS_SetPropertyStr(ctx, process, "signalWatch", JS_NewCFunction(ctx, t2_signal_watch, "signalWatch", 2));

    JS_SetPropertyStr(ctx, natives, "process", process);
}
