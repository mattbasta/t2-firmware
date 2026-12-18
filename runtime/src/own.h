/*
 * Tessel 2 runtime — who frees what.
 *
 * The helpers behind the rules in runtime/docs/c-rules.md. Each one turns
 * something that had to be remembered on every exit path into something the
 * compiler does: gcc and clang run a cleanup function when a variable goes out
 * of scope, whichever return statement got it there.
 *
 * SPDX-License-Identifier: MIT
 */

#ifndef T2_OWN_H
#define T2_OWN_H

#include <quickjs.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define T2_COUNTOF(x) (sizeof(x) / sizeof((x)[0]))

/* Runs fn(&variable) when the variable goes out of scope. */
#define T2_CLEANUP(fn) __attribute__((cleanup(fn)))

/* --- strings ---------------------------------------------------------------- */

typedef struct {
    JSContext *ctx;
    const char *str;
} t2_held_cstring_t;

static inline void t2_held_cstring_end(t2_held_cstring_t *h) {
    if (h->str) {
        JS_FreeCString(h->ctx, h->str);
    }
}

/* Declares `name`, the UTF-8 text of a JS value, for the rest of the scope.
 * NULL when the conversion threw. */
#define T2_CSTRING(name, ctx, value)                                                           \
    T2_CLEANUP(t2_held_cstring_end)                                                            \
    t2_held_cstring_t name##_held = { (ctx), JS_ToCString((ctx), (value)) };                   \
    const char *const name = name##_held.str

/* The same, with the length: text from JS may have NULs in it. */
#define T2_CSTRING_LEN(name, len, ctx, value)                                                  \
    T2_CLEANUP(t2_held_cstring_end)                                                            \
    t2_held_cstring_t name##_held = { (ctx), JS_ToCStringLen((ctx), &(len), (value)) };        \
    const char *const name = name##_held.str

/* --- values ------------------------------------------------------------------ */

typedef struct {
    JSContext *ctx;
    JSValue value;
} t2_held_value_t;

static inline void t2_held_value_end(t2_held_value_t *h) {
    JS_FreeValue(h->ctx, h->value);
}

/* Declares `name`, an owned JS value that is freed at the end of the scope. */
#define T2_LOCAL(name, ctx, expr)                                                              \
    T2_CLEANUP(t2_held_value_end) t2_held_value_t name##_held = { (ctx), (expr) };             \
    const JSValue name = name##_held.value

/* Empties a slot and hands over what was in it. */
static inline JSValue t2_take(JSValue *slot) {
    JSValue value = *slot;

    *slot = JS_UNDEFINED;

    return value;
}

/* Points a slot at another value. The old one is freed last: freeing can run a
 * finalizer, and by then the slot must not name something that is going away. */
static inline void t2_set(JSContext *ctx, JSValue *slot, JSValue value) {
    JSValue old = *slot;

    *slot = JS_DupValue(ctx, value);
    JS_FreeValue(ctx, old);
}

/* --- memory ------------------------------------------------------------------ */

typedef struct {
    JSContext *ctx;
    void *ptr;
} t2_held_memory_t;

static inline void t2_held_memory_end(t2_held_memory_t *h) {
    js_free(h->ctx, h->ptr);
}

/* Zeroed memory for count elements, or NULL with an exception pending. The
 * count is usually the length of a JS array, and size_t is 32 bits on the
 * board, where the product of the two can wrap. */
static inline void *t2_alloc_array(JSContext *ctx, size_t count, size_t size) {
    if (size != 0 && count > SIZE_MAX / size) {
        JS_ThrowOutOfMemory(ctx);

        return NULL;
    }

    return js_mallocz(ctx, count * size);
}

/* Declares `name`, an array that is freed at the end of the scope unless
 * T2_KEEP(name) hands it on. */
#define T2_ARRAY(type, name, ctx, count)                                                       \
    T2_CLEANUP(t2_held_memory_end)                                                             \
    t2_held_memory_t name##_held = { (ctx), t2_alloc_array((ctx), (count), sizeof(type)) };    \
    type *const name = name##_held.ptr

/* Cancels the cleanup of a T2_ARRAY: something else owns it from here. */
#define T2_KEEP(name) ((void) (name##_held.ptr = NULL))

/* --- buffers in use ---------------------------------------------------------- */

/* The bytes of a Uint8Array and how many of them there are: what
 * JS_GetUint8Array answers, with a length that can be believed. The engine's own
 * (quickjs-ng 0.16.0) reports the length a view was made with. A view made with
 * none follows its buffer, and when that has been resize()d smaller the engine
 * still claims the old size, past the end of what is allocated. This never
 * says more than the buffer holds. (After a resize() larger it says the old,
 * smaller size, which is wrong and harmless; a newer engine says the right one.)
 *
 * NULL exactly when JS_GetUint8Array gives NULL. */
uint8_t *t2_bytes(JSContext *ctx, size_t *length, JSValueConst view);

/* The same, for where an empty Uint8Array is as good as any other: one of those
 * may have no memory behind it, and this points somewhere that is not NULL. So
 * NULL only with an exception pending, for what is not a Uint8Array. */
uint8_t *t2_bytes_of(JSContext *ctx, JSValueConst view, size_t *length);

/* A reference to a typed array keeps the object alive, not its memory: JS can
 * take that away with transfer(), resize() or a transfer list while libuv is
 * still reading or writing there. So C that holds a pointer into a buffer while
 * JS can run pins it, and the JS side refuses to detach a buffer that is pinned
 * (runtime/js/pins.js). */
typedef struct t2_pin {
    struct t2_pin *prev;
    struct t2_pin *next;
    JSValue buffer; /* the ArrayBuffer behind the view */
} t2_pin_t;

/* A pin that is all zeroes is empty, and releasing it does nothing. */
int t2_pin_bytes(JSContext *ctx, t2_pin_t *pin, JSValue view);
void t2_unpin(JSContext *ctx, t2_pin_t *pin);

/* isPinned(arrayBuffer), for pins.js. */
JSValue t2_is_pinned(JSContext *ctx, JSValue this_val, int argc, JSValue *argv);

/* --- calling JS -------------------------------------------------------------- */

/* Calls back into JS from the event loop, where there is nowhere to throw: an
 * exception is reported, naming `where`. Frees the arguments. The function is
 * held for the length of the call, because what it runs may drop the last
 * other reference to it. Not a function: nothing is called. */
void t2_call(JSContext *ctx, JSValue func, int argc, JSValue *argv, const char *where);

#endif
