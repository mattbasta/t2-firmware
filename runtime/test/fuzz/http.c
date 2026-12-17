/*
 * The HTTP parser (runtime/src/http.c over llhttp) against input nobody would
 * send, and against callbacks nobody would write.
 *
 * An input is ten hexadecimal digits, a newline, and the bytes off the wire:
 *
 *   0    1: a response rather than a request; 2: skip finish(); 4: parse it all
 *        a second time with the same parser, as a kept-alive connection does
 *   1-3  which kinds of leniency are on
 *   4    how the bytes are split: 0 for not at all, otherwise this many at a time
 *   5    what a callback does wrong, see misbehave()
 *   6-7  which call does it, counting from 0
 *   8    the limit on header bytes
 *   9    the limit on the number of headers
 *
 * Any character counts as a digit, by its low four bits, so that every mutation
 * of an input is an input.
 *
 * Besides what the sanitizers watch for, this checks two things itself. A body
 * range must lie inside the buffer it refers to. And if nothing misbehaves, the
 * parser must report the same message however the bytes were split: where TCP
 * cuts them is the sender's choice, and a server that can be made to read one
 * request two ways is how requests are smuggled past a proxy.
 *
 * SPDX-License-Identifier: MIT
 */

#include "t2.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SETTINGS 11

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size);

const char *const t2_fuzz_words[] = {
    "\r\n", "\r\n\r\n", "\n", "\r", "GET / HTTP/1.1\r\n", "POST /a?b=c HTTP/1.1\r\n", "HTTP/1.1 200 OK\r\n", "HTTP/1.0 ",
    "HTTP/1.1 101 Switching Protocols\r\n", "HTTP/1.1 304 Not Modified\r\n", "Content-Length: ", "Content-Length: 5\r\n",
    "Transfer-Encoding: chunked\r\n", "Transfer-Encoding: gzip, chunked\r\n", "Connection: close\r\n",
    "Connection: keep-alive, Upgrade\r\n", "Upgrade: websocket\r\n", "Host: a\r\n", "a: b\r\n", ": ", "0\r\n\r\n",
    "5\r\nhello\r\n", "5;ext=\"quoted \\\" value\"\r\nhello\r\n", "ffffffffffffffff\r\n", "0\r\nTrailer: x\r\n\r\n",
    "18446744073709551616", "4294967296", "\xff\xfe", "\xc3\xa9", " \t", "CONNECT a:1 HTTP/1.1\r\n", "PRI * HTTP/2.0\r\n\r\n",
    "QUERY / HTTP/1.1\r\n", "chunked, chunked", "Proxy-Connection: ", NULL
};

static JSContext *ctx;
static JSValue http;
static bool verbose; /* FUZZ_VERBOSE: print what the parser reports */

/* What one parse said, boiled down to something two can be compared by. The
 * messages that were completed, and whether the rest was refused. Not what had
 * been said of a message before it was refused, nor why it was: both depend on
 * the split, and neither reaches anyone. */
typedef struct {
    uint64_t text; /* a hash of every event but the body's */
    uint64_t body; /* a hash of the body's bytes, however they were divided */
    unsigned messages;
    bool refused;
} story_t;

static struct {
    int misbehavior;
    int when;
    int calls;
    int depth;
    bool upgrade; /* the message being read asks to change protocol */
    bool over;    /* and has ended, so the rest is not for the parser */
    const uint8_t *chunk; /* what execute() was last given */
    size_t chunk_len;
    const uint8_t *data; /* the wire, for re-entering with */
    size_t size;
    story_t story;   /* as of the last complete message */
    uint64_t text;   /* and as of now */
    uint64_t body;
} now;

static void mix(uint64_t *h, const void *data, size_t len) {
    const uint8_t *p = data;

    for (size_t i = 0; i < len; i++) {
        *h = (*h ^ p[i]) * 1099511628211u;
    }
}

static void drop_exception(void) {
    JS_FreeValue(ctx, JS_GetException(ctx));
}

/* A buffer of exactly this size, so that one byte past the end is out of it. */
static void free_bytes(JSRuntime *rt, void *opaque, void *ptr) {
    free(ptr);
}

static void *realloc_bytes(JSRuntime *rt, void *opaque, void *ptr, size_t size) {
    if (size == 0) {
        free_bytes(rt, opaque, ptr);

        return NULL;
    }

    return realloc(ptr, size);
}

static JSValue invoke(JSValue parser, const char *name, int argc, JSValue *argv) {
    JSAtom atom = JS_NewAtom(ctx, name);
    JSValue ret = JS_Invoke(ctx, parser, atom, argc, argv);

    JS_FreeAtom(ctx, atom);

    for (int i = 0; i < argc; i++) {
        JS_FreeValue(ctx, argv[i]);
    }

    return ret;
}

/* Runs execute() on a copy, and says what came of it. */
static JSValue execute(JSValue parser, const uint8_t *data, size_t size) {
    const uint8_t *outer = now.chunk;
    size_t outer_len = now.chunk_len;
    uint8_t *copy = malloc(size ? size : 1);

    memcpy(copy, data, size);
    now.chunk = copy;
    now.chunk_len = size;

    JSValue view = JS_NewUint8Array(ctx, copy, size, realloc_bytes, NULL, false);
    JSValue ret = invoke(parser, "execute", 1, &view);

    now.chunk = outer;
    now.chunk_len = outer_len;

    return ret;
}

static JSValue initialize(JSValue parser, const uint8_t *settings) {
    static const int limits[] = { 16384, 80, 1, 0, 1 << 30, 256, 1024, 4096 };
    JSValue args[3] = {
        JS_NewInt32(ctx, settings[0] & 1 ? 2 : 1),
        JS_NewInt32(ctx, limits[settings[8] & 7]),
        JS_NewInt32(ctx, (settings[1] & 15) << 8 | (settings[2] & 15) << 4 | (settings[3] & 15)),
    };

    return invoke(parser, "initialize", 3, args);
}

/* The things a program might do from inside a callback. Returns an exception
 * to throw one. */
static JSValue misbehave(JSValue parser) {
    static const uint8_t other[] = "POST /other HTTP/1.1\r\nHost: b\r\nContent-Length: 3\r\n\r\nabc";
    static const uint8_t half[] = "GET /half HTTP/1.1\r\nHos";
    static const uint8_t settings[SETTINGS] = { 0 };

    switch (now.misbehavior) {
        case 1: return JS_ThrowTypeError(ctx, "thrown from a callback");
        case 2: JS_FreeValue(ctx, execute(parser, other, sizeof(other) - 1)); break;
        case 3: JS_FreeValue(ctx, execute(parser, half, sizeof(half) - 1)); break;
        case 4: JS_FreeValue(ctx, execute(parser, now.data, now.size)); break;
        case 5: JS_FreeValue(ctx, invoke(parser, "release", 0, NULL)); break;
        case 6: JS_FreeValue(ctx, invoke(parser, "pause", 0, NULL)); break;
        case 7: JS_FreeValue(ctx, invoke(parser, "resume", 0, NULL)); break;
        case 8: JS_FreeValue(ctx, initialize(parser, settings)); break;
        case 9: JS_FreeValue(ctx, invoke(parser, "finish", 0, NULL)); break;
        case 10: return JS_NewInt32(ctx, 1);
        case 11: return JS_NewInt32(ctx, 2);
        case 12: return JS_NewInt32(ctx, -1);
        case 13: JS_RunGC(JS_GetRuntime(ctx)); break;
        default: break;
    }

    if (JS_HasException(ctx)) {
        drop_exception();
    }

    return JS_UNDEFINED;
}

/* Everything the parser calls. magic is the slot. */
static JSValue on_event(JSContext *c, JSValue this_val, int argc, JSValue *argv, int magic) {
    enum { HEADERS_COMPLETE = 2, MESSAGE_COMPLETE = 4, BODY_RANGE = 7 };

    if (magic == HEADERS_COMPLETE) {
        int32_t status = 0;

        /* A 101 changes protocol whether or not it says to. */
        JS_ToInt32(ctx, &status, argv[5]);
        now.upgrade = JS_ToBool(ctx, argv[7]) || status == 101;
    } else if (magic == MESSAGE_COMPLETE) {
        now.over = now.upgrade;
    }

    if (magic == BODY_RANGE) {
        int64_t from, to;

        JS_ToInt64(ctx, &from, argv[0]);
        JS_ToInt64(ctx, &to, argv[1]);

        if (from < 0 || to < from || (uint64_t) to > now.chunk_len) {
            fprintf(stderr, "body range %lld-%lld of a %zu byte buffer\n", (long long) from, (long long) to, now.chunk_len);
            abort();
        }

        mix(&now.body, now.chunk + from, to - from);

        if (verbose) {
            fprintf(stderr, "  body %.*s\n", (int) (to - from), now.chunk + from);
        }
    } else {
        mix(&now.text, &magic, sizeof(magic));

        for (int i = 0; i < argc; i++) {
            /* Arrays come out as their elements, joined. */
            T2_CSTRING(text, ctx, argv[i]);

            if (text) {
                mix(&now.text, text, strlen(text) + 1);
            }

            if (verbose) {
                fprintf(stderr, "  [%d] %d: %s\n", magic, i, text ? text : "(unprintable)");
            }
        }

        if (magic == MESSAGE_COMPLETE) {
            now.story.text = now.text;
            now.story.body = now.body;
            now.story.messages++;
        }
    }

    if (now.calls++ == now.when && now.misbehavior && now.depth < 3) {
        now.depth++;

        JSValue ret = misbehave(this_val);

        now.depth--;

        return ret;
    }

    return JS_UNDEFINED;
}

static void note_result(JSValue result) {
    if (JS_IsException(result)) {
        drop_exception();
        now.story.refused = true;
    } else if (JS_IsObject(result)) {
        now.story.refused = true;

        if (verbose) {
            T2_LOCAL(code, ctx, JS_GetPropertyStr(ctx, result, "code"));
            T2_CSTRING(text, ctx, code);

            fprintf(stderr, "  refused: %s\n", text);
        }
    }

    JS_FreeValue(ctx, result);
}

static story_t parse(const uint8_t *settings, const uint8_t *data, size_t size, size_t step) {
    T2_LOCAL(make, ctx, JS_GetPropertyStr(ctx, http, "parser"));
    T2_LOCAL(parser, ctx, JS_Call(ctx, make, JS_UNDEFINED, 0, NULL));

    for (int slot = 0; slot < 8; slot++) {
        JS_SetPropertyUint32(ctx, parser, slot, JS_NewCFunctionMagic(ctx, on_event, "", 9, JS_CFUNC_generic_magic, slot));
    }

    JS_SetPropertyStr(ctx, parser, "maxHeaderPairs", JS_NewInt32(ctx, (settings[9] & 15) * (settings[9] & 15) * 2));

    now.calls = 0;
    now.story = (story_t) { 0 };
    now.text = now.body = 14695981039346656037u;
    now.data = data;
    now.size = size;

    for (int round = settings[0] & 4 ? 2 : 1; round > 0; round--) {
        JS_FreeValue(ctx, initialize(parser, settings));
        now.upgrade = now.over = false;
        /* Leaving out what was said of a message the last round refused. */
        now.text = now.story.messages ? now.story.text : 14695981039346656037u;
        now.body = now.story.messages ? now.story.body : 14695981039346656037u;

        for (size_t at = 0; at < size;) {
            size_t len = step && size - at > step ? step : size - at;
            JSValue result = execute(parser, data + at, len);
            int64_t taken = -1;

            if (JS_IsNumber(result)) {
                JS_ToInt64(ctx, &taken, result);
            }

            note_result(result);

            /* An error, or what follows is no longer HTTP. The count alone does
             * not say so when the buffer ended where the message did. */
            if (taken != (int64_t) len || now.over) {
                break;
            }

            at += len;
        }

        if (!(settings[0] & 2)) {
            note_result(invoke(parser, "finish", 0, NULL));
        }
    }

    return now.story;
}

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size) {
    if (!ctx) {
        ctx = JS_NewContext(JS_NewRuntime());

        JSValue natives = JS_NewObject(ctx);

        t2_register_http(ctx, natives);
        http = JS_GetPropertyStr(ctx, natives, "http");
        JS_FreeValue(ctx, natives);
        verbose = getenv("FUZZ_VERBOSE") != NULL;
    }

    if (size < SETTINGS) {
        return 0;
    }

    const uint8_t *settings = data;

    data += SETTINGS;
    size -= SETTINGS;

    now.misbehavior = settings[5] & 15;
    now.when = (settings[6] & 15) << 4 | (settings[7] & 15);

    story_t one = parse(settings, data, size, settings[4] & 15);

    if (now.misbehavior == 0) {
        if (verbose) {
            fprintf(stderr, "split the other way:\n");
        }

        story_t other = parse(settings, data, size, settings[4] & 15 ? 0 : 1);

        if (one.text != other.text || one.body != other.body || one.messages != other.messages ||
            one.refused != other.refused) {
            fprintf(stderr, "the same bytes, split differently, parsed differently\n");
            abort();
        }
    }

    return 0;
}
