/*
 * Tessel 2 runtime — the parts of own.h that are not macros.
 *
 * Apart from natives.c so that a piece of the native layer can be linked
 * without all of it, which is how the fuzzer takes http.c.
 *
 * SPDX-License-Identifier: MIT
 */

#include "t2.h"

#include <stdio.h>

/* A callback invoked from inside a libuv callback has nowhere to throw. The JS
 * layer wraps everything it installs and routes exceptions to
 * process.on('uncaughtException'), so reaching this means the wrapper itself
 * failed — which is worth saying out loud rather than swallowing. */
void t2_report_exception(JSContext *ctx, const char *where) {
    T2_LOCAL(exc, ctx, JS_GetException(ctx));
    T2_CSTRING(text, ctx, exc);

    fprintf(stderr, "node: unhandled exception in %s: %s\n", where, text ? text : "(unprintable)");

    if (!text) {
        JS_FreeValue(ctx, JS_GetException(ctx)); /* from trying */
    }
}

void t2_call(JSContext *ctx, JSValue func, int argc, JSValue *argv, const char *where) {
    if (JS_IsFunction(ctx, func)) {
        T2_LOCAL(held, ctx, JS_DupValue(ctx, func));
        T2_LOCAL(ret, ctx, JS_Call(ctx, held, JS_UNDEFINED, argc, argv));

        if (JS_IsException(ret)) {
            t2_report_exception(ctx, where);
        }
    }

    for (int i = 0; i < argc; i++) {
        JS_FreeValue(ctx, argv[i]);
    }
}

uint8_t *t2_bytes(JSContext *ctx, size_t *length, JSValueConst view) {
    size_t offset;
    size_t held;
    uint8_t *bytes = JS_GetUint8Array(ctx, length, view);

    if (!bytes) {
        return NULL;
    }

    T2_LOCAL(buffer, ctx, JS_GetTypedArrayBuffer(ctx, view, &offset, NULL, NULL));

    /* Neither can fail for what JS_GetUint8Array has just accepted, but a length
     * that was not checked is not one to hand on. */
    if (JS_IsException(buffer) || !JS_GetArrayBuffer(ctx, &held, buffer)) {
        *length = 0;

        return NULL;
    }

    size_t left = held > offset ? held - offset : 0;

    if (*length > left) {
        *length = left;
    }

    return bytes;
}

uint8_t *t2_bytes_of(JSContext *ctx, JSValueConst view, size_t *length) {
    static uint8_t none[1];
    uint8_t *bytes = t2_bytes(ctx, length, view);

    if (!bytes && !JS_HasException(ctx)) {
        *length = 0;

        return none;
    }

    return bytes;
}

/* Every buffer C is using right now; see own.h. Rarely more than a few. */
static t2_pin_t t2_pins = { &t2_pins, &t2_pins, JS_UNDEFINED };

int t2_pin_bytes(JSContext *ctx, t2_pin_t *pin, JSValue view) {
    JSValue buffer = JS_GetTypedArrayBuffer(ctx, view, NULL, NULL, NULL);

    if (JS_IsException(buffer)) {
        return -1;
    }

    pin->buffer = buffer;
    pin->prev = t2_pins.prev;
    pin->next = &t2_pins;
    t2_pins.prev->next = pin;
    t2_pins.prev = pin;

    return 0;
}

void t2_unpin(JSContext *ctx, t2_pin_t *pin) {
    if (!pin->next) {
        return;
    }

    pin->prev->next = pin->next;
    pin->next->prev = pin->prev;
    pin->prev = NULL;
    pin->next = NULL;

    JS_FreeValue(ctx, t2_take(&pin->buffer));
}

/* isPinned(arrayBuffer) -> whether C is using its memory. */
JSValue t2_is_pinned(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    for (t2_pin_t *pin = t2_pins.next; pin != &t2_pins; pin = pin->next) {
        if (JS_IsStrictEqual(ctx, pin->buffer, argv[0])) {
            return JS_TRUE;
        }
    }

    return JS_FALSE;
}
