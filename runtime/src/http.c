/*
 * Tessel 2 runtime — HTTP parser.
 *
 * llhttp, made callable from JS. One object is one parser; bytes go in through
 * execute() and what they mean comes back as calls on that same object, at the
 * slots named by the constants exported beside it. What those calls do — and
 * everything else about HTTP — is in JS: runtime/js/node/internal/http_parser.js
 * gives this the shape Node's own _http_*.js files expect.
 *
 * Where this makes a decision rather than passing one through, it is Node's
 * decision (src/node_http_parser.cc, v26.13.1), because the limits here are the
 * ones that keep a hostile peer from filling 64 MB of memory: headers past the
 * configured size, too many of them, or chunk extensions without end all stop
 * the parse.
 *
 * The text of a message arrives in pieces, split wherever TCP split it, and the
 * buffer a piece points into is gone after execute() returns. So every piece is
 * copied at once into one buffer per parser, and a string is an offset into it.
 * The pieces of one string always arrive back to back, which is what makes
 * appending enough.
 *
 * SPDX-License-Identifier: MIT
 */

#include "t2.h"

#include <llhttp.h>
#include <string.h>
#include <uv.h>

/* More header fields than this are handed to JS in batches. */
#define T2_HTTP_MAX_FIELDS 32
#define T2_HTTP_MAX_CHUNK_EXTENSIONS 16384

/* Text kept between messages rather than freed. Ordinary headers fit. */
#define T2_HTTP_KEEP_TEXT 2048

/* The most text one message's headers may come to, whatever JS allows. */
#define T2_HTTP_MAX_TEXT ((size_t) 64 * 1024 * 1024)

enum {
    T2_ON_MESSAGE_BEGIN,
    T2_ON_HEADERS,
    T2_ON_HEADERS_COMPLETE,
    T2_ON_BODY,
    T2_ON_MESSAGE_COMPLETE,
    T2_ON_EXECUTE,
    T2_ON_TIMEOUT,
    T2_ON_BODY_RANGE
};

typedef struct {
    uint32_t offset;
    uint32_t length;
} t2_text_t;

typedef struct {
    llhttp_t parser; /* first, so an llhttp_t* is a t2_http_t* */
    JSContext *ctx;
    /* Borrowed, and valid only during execute(): the caller holds it. */
    JSValue self;
    const char *data;
    size_t data_len;

    char *text;
    size_t text_len;
    size_t text_cap;
    t2_text_t url;
    t2_text_t status;
    t2_text_t fields[T2_HTTP_MAX_FIELDS];
    t2_text_t values[T2_HTTP_MAX_FIELDS];
    unsigned num_fields;
    unsigned num_values;

    uint64_t header_bytes;
    uint64_t max_header_bytes;
    uint64_t extension_bytes;
    int64_t header_pairs;
    int64_t max_header_pairs; /* -1 until asked for */

    /* When the message now arriving began, in ms; 0 between messages. */
    uint64_t message_start;
    bool received_data;
    bool headers_completed;
    bool flushed;
    bool threw;
    bool released;
} t2_http_t;

static JSClassID t2_http_class_id;

/* --- text ------------------------------------------------------------------ */

static int t2_http_fail(t2_http_t *s, const char *reason) {
    llhttp_set_error_reason(&s->parser, reason);

    return HPE_USER;
}

/* An exception is pending in the engine; stop parsing so execute() can raise it. */
static int t2_http_threw(t2_http_t *s) {
    s->threw = true;
    llhttp_set_error_reason(&s->parser, "HPE_JS_EXCEPTION:JS Exception");

    return HPE_USER;
}

static int t2_text_append(t2_http_t *s, t2_text_t *text, const char *at, size_t length) {
    if (length == 0) {
        return 0; /* llhttp does report empty spans */
    }

    /* Offsets and lengths are 32 bits, and so is size_t on the board. Nothing
     * gets near this while there is a limit on headers, but the limit is JS's
     * to set. */
    if (length > T2_HTTP_MAX_TEXT - s->text_len) {
        return t2_http_fail(s, "HPE_HEADER_OVERFLOW:Header overflow");
    }

    if (s->text_len + length > s->text_cap) {
        size_t cap = s->text_cap ? s->text_cap : 512;

        while (cap < s->text_len + length) {
            cap *= 2;
        }

        char *grown = js_realloc(s->ctx, s->text, cap);

        if (!grown) {
            return t2_http_threw(s);
        }

        s->text = grown;
        s->text_cap = cap;
    }

    if (text->length == 0) {
        text->offset = s->text_len;
    }

    memcpy(s->text + s->text_len, at, length);
    s->text_len += length;
    text->length += length;

    return 0;
}

static void t2_text_reset(t2_http_t *s) {
    s->text_len = 0;
    s->num_fields = 0;
    s->num_values = 0;
    s->url.length = 0;
    s->status.length = 0;
}

/* Header text is Latin-1: one byte, one character, whatever it was meant to be. */
static JSValue t2_text_to_js(t2_http_t *s, t2_text_t text) {
    const uint8_t *bytes = (const uint8_t *) s->text + text.offset;
    bool ascii = true;

    if (text.length == 0) {
        return JS_NewStringLen(s->ctx, "", 0);
    }

    for (uint32_t i = 0; i < text.length && ascii; i++) {
        ascii = bytes[i] < 0x80;
    }

    if (ascii) {
        return JS_NewStringLen(s->ctx, (const char *) bytes, text.length);
    }

    T2_ARRAY(uint16_t, wide, s->ctx, text.length);

    if (!wide) {
        return JS_EXCEPTION;
    }

    for (uint32_t i = 0; i < text.length; i++) {
        wide[i] = bytes[i];
    }

    return JS_NewStringUTF16(s->ctx, wide, text.length);
}

static t2_text_t t2_text_trim(t2_http_t *s, t2_text_t text) {
    while (text.length > 0) {
        char last = s->text[text.offset + text.length - 1];

        if (last != ' ' && last != '\t') {
            break;
        }

        text.length--;
    }

    return text;
}

/* [name, value, name, value, ...] */
static JSValue t2_http_headers(t2_http_t *s) {
    JSValue headers = JS_NewArray(s->ctx);

    for (unsigned i = 0; i < s->num_values && !JS_IsException(headers); i++) {
        T2_LOCAL(name, s->ctx, t2_text_to_js(s, s->fields[i]));
        T2_LOCAL(value, s->ctx, t2_text_to_js(s, t2_text_trim(s, s->values[i])));

        /* Setting frees the value even when it fails. */
        if (JS_IsException(name) || JS_IsException(value) ||
            JS_SetPropertyUint32(s->ctx, headers, i * 2, JS_DupValue(s->ctx, name)) < 0 ||
            JS_SetPropertyUint32(s->ctx, headers, i * 2 + 1, JS_DupValue(s->ctx, value)) < 0) {
            JS_FreeValue(s->ctx, headers);
            headers = JS_EXCEPTION;
        }
    }

    return headers;
}

/* --- calling out ----------------------------------------------------------- */

/* Calls the function in a slot, if there is one. Takes ownership of argv. The
 * result's integer value lands in *result when that is asked for. */
static int t2_http_call(t2_http_t *s, uint32_t slot, int argc, JSValue *argv, int32_t *result) {
    JSContext *ctx = s->ctx;
    int rv = 0;

    for (int i = 0; i < argc; i++) {
        if (JS_IsException(argv[i])) {
            rv = t2_http_threw(s);
        }
    }

    if (rv == 0) {
        T2_LOCAL(func, ctx, JS_GetPropertyUint32(ctx, s->self, slot));

        if (JS_IsException(func)) {
            rv = t2_http_threw(s);
        } else if (JS_IsFunction(ctx, func)) {
            T2_LOCAL(ret, ctx, JS_Call(ctx, func, s->self, argc, argv));

            if (JS_IsException(ret) || (result && JS_ToInt32(ctx, result, ret))) {
                rv = t2_http_threw(s);
            }
        }
    }

    for (int i = 0; i < argc; i++) {
        JS_FreeValue(ctx, argv[i]);
    }

    return rv;
}

/* Hands over the header fields collected so far, and the URL with the first of
 * them. Trailers go this way too. */
static int t2_http_flush(t2_http_t *s) {
    JSValue argv[2] = { t2_http_headers(s), t2_text_to_js(s, s->url) };

    s->flushed = true;

    return t2_http_call(s, T2_ON_HEADERS, 2, argv, NULL);
}

/* --- limits ---------------------------------------------------------------- */

static int t2_http_count_bytes(t2_http_t *s, size_t length) {
    s->header_bytes += length;

    return s->header_bytes >= s->max_header_bytes ? t2_http_fail(s, "HPE_HEADER_OVERFLOW:Header overflow") : 0;
}

static int t2_http_count_pair(t2_http_t *s) {
    if (s->parser.type != HTTP_REQUEST) {
        return 0;
    }

    /* Set by the server after initialize(), so it is asked for at the first
     * header of each message. */
    if (s->max_header_pairs < 0) {
        T2_LOCAL(limit, s->ctx, JS_GetPropertyStr(s->ctx, s->self, "maxHeaderPairs"));
        int64_t value = 0;

        if (JS_IsException(limit)) {
            return t2_http_threw(s);
        }

        if (JS_IsNumber(limit)) {
            JS_ToInt64(s->ctx, &value, limit);
        }

        s->max_header_pairs = value > 0 ? value : 0;
    }

    s->header_pairs += 2;

    if (s->max_header_pairs > 0 && s->header_pairs > s->max_header_pairs) {
        return t2_http_fail(s, "HPE_HEADER_OVERFLOW:Header overflow");
    }

    return 0;
}

/* --- llhttp callbacks ------------------------------------------------------ */

/* Text is only ever taken from the buffer now being parsed. llhttp keeps a
 * pointer to where a span began, and t2_http_run_inside() is what keeps it
 * pointing into this one. This is the check that it did. */
static int t2_http_span(t2_http_t *s, const char *at, size_t length) {
    uintptr_t begin = (uintptr_t) s->data;
    uintptr_t pos = (uintptr_t) at;

    if (pos < begin || pos - begin > s->data_len || length > s->data_len - (pos - begin)) {
        return t2_http_fail(s, "HPE_REENTRANT_EXECUTE:Parser re-entered in the middle of data");
    }

    return 0;
}

/* A parser that has been released has nobody to tell. */
#define T2_HTTP_ENTER(s, p)                                                                                            \
    t2_http_t *s = (t2_http_t *) (p);                                                                                  \
    if (s->released) {                                                                                                 \
        return 0;                                                                                                      \
    }

#define T2_HTTP_ENTER_SPAN(s, p, at, length)                                                                           \
    T2_HTTP_ENTER(s, p)                                                                                                \
    {                                                                                                                  \
        int bad = t2_http_span(s, at, length);                                                                         \
        if (bad) {                                                                                                     \
            return bad;                                                                                                \
        }                                                                                                              \
    }

static int t2_http_on_message_begin(llhttp_t *p) {
    T2_HTTP_ENTER(s, p)

    t2_text_reset(s);
    s->headers_completed = false;
    s->flushed = false;
    s->header_bytes = 0;
    s->header_pairs = 0;
    s->extension_bytes = 0;
    s->received_data = true;
    s->message_start = uv_hrtime() / 1000000;
    s->max_header_pairs = -1;

    return t2_http_call(s, T2_ON_MESSAGE_BEGIN, 0, NULL, NULL);
}

static int t2_http_on_url(llhttp_t *p, const char *at, size_t length) {
    T2_HTTP_ENTER_SPAN(s, p, at, length)

    int rv = t2_http_count_bytes(s, length);

    return rv ? rv : t2_text_append(s, &s->url, at, length);
}

static int t2_http_on_status(llhttp_t *p, const char *at, size_t length) {
    T2_HTTP_ENTER_SPAN(s, p, at, length)

    int rv = t2_http_count_bytes(s, length);

    return rv ? rv : t2_text_append(s, &s->status, at, length);
}

static int t2_http_on_header_field(llhttp_t *p, const char *at, size_t length) {
    T2_HTTP_ENTER_SPAN(s, p, at, length)

    int rv = t2_http_count_bytes(s, length);

    if (rv) {
        return rv;
    }

    if (s->num_fields == s->num_values) { /* a new field */
        rv = t2_http_count_pair(s);

        if (rv == 0 && s->num_fields == T2_HTTP_MAX_FIELDS) {
            rv = t2_http_flush(s);
            t2_text_reset(s);
        }

        if (rv) {
            return rv;
        }

        s->fields[s->num_fields++].length = 0;
    }

    return t2_text_append(s, &s->fields[s->num_fields - 1], at, length);
}

static int t2_http_on_header_value(llhttp_t *p, const char *at, size_t length) {
    T2_HTTP_ENTER_SPAN(s, p, at, length)

    int rv = t2_http_count_bytes(s, length);

    if (rv) {
        return rv;
    }

    /* A value with no field to belong to, which nothing should produce. The
     * subtractions below count on it. */
    if (s->num_fields == 0) {
        return t2_http_fail(s, "HPE_REENTRANT_EXECUTE:Parser re-entered in the middle of a header");
    }

    if (s->num_values != s->num_fields) {
        s->values[s->num_values++].length = 0;
    }

    return t2_text_append(s, &s->values[s->num_values - 1], at, length);
}

static int t2_http_on_headers_complete(llhttp_t *p) {
    T2_HTTP_ENTER(s, p)

    JSContext *ctx = s->ctx;
    bool request = s->parser.type == HTTP_REQUEST;
    bool flushed = s->flushed;

    s->headers_completed = true;
    s->header_bytes = 0;

    if (flushed) {
        int rv = t2_http_flush(s);

        if (rv) {
            return rv;
        }
    }

    JSValue argv[] = {
        JS_NewInt32(ctx, s->parser.http_major),
        JS_NewInt32(ctx, s->parser.http_minor),
        flushed ? JS_UNDEFINED : t2_http_headers(s),
        request ? JS_NewInt32(ctx, s->parser.method) : JS_UNDEFINED,
        request && !flushed ? t2_text_to_js(s, s->url) : JS_UNDEFINED,
        request ? JS_UNDEFINED : JS_NewInt32(ctx, s->parser.status_code),
        request ? JS_UNDEFINED : t2_text_to_js(s, s->status),
        JS_NewBool(ctx, s->parser.upgrade),
        JS_NewBool(ctx, llhttp_should_keep_alive(&s->parser)),
    };

    /* What is left of the buffer is for trailers. */
    t2_text_reset(s);
    s->header_pairs = 0;
    s->max_header_pairs = -1;

    /* The answer tells llhttp whether a body follows: 1 for none, as after a
     * HEAD, 2 for none and the connection is now something else. */
    int32_t answer = 0;
    int rv = t2_http_call(s, T2_ON_HEADERS_COMPLETE, T2_COUNTOF(argv), argv, &answer);

    return rv ? rv : answer;
}

static int t2_http_on_body(llhttp_t *p, const char *at, size_t length) {
    T2_HTTP_ENTER_SPAN(s, p, at, length)

    if (length == 0) {
        return 0;
    }

    /* Where the body is, not a copy of it: JS has the buffer already. */
    JSValue argv[2] = { JS_NewInt64(s->ctx, at - s->data), JS_NewInt64(s->ctx, at - s->data + length) };

    return t2_http_call(s, T2_ON_BODY_RANGE, 2, argv, NULL);
}

static int t2_http_on_message_complete(llhttp_t *p) {
    T2_HTTP_ENTER(s, p)

    s->message_start = 0;

    if (s->num_fields) {
        int rv = t2_http_flush(s);

        if (rv) {
            return rv;
        }
    }

    s->header_pairs = 0;
    t2_text_reset(s);

    if (s->text_cap > T2_HTTP_KEEP_TEXT) {
        js_free(s->ctx, s->text);
        s->text = NULL;
        s->text_cap = 0;
    }

    return t2_http_call(s, T2_ON_MESSAGE_COMPLETE, 0, NULL, NULL);
}

static int t2_http_on_chunk_extension(llhttp_t *p, const char *at, size_t length) {
    T2_HTTP_ENTER_SPAN(s, p, at, length)

    s->extension_bytes += length;

    return s->extension_bytes > T2_HTTP_MAX_CHUNK_EXTENSIONS
        ? t2_http_fail(s, "HPE_CHUNK_EXTENSIONS_OVERFLOW:Chunk extensions overflow")
        : 0;
}

static int t2_http_on_chunk_header(llhttp_t *p) {
    T2_HTTP_ENTER(s, p)

    s->header_bytes = 0;
    s->extension_bytes = 0;

    return 0;
}

static int t2_http_on_chunk_complete(llhttp_t *p) {
    T2_HTTP_ENTER(s, p)

    s->header_bytes = 0;

    return 0;
}

static const llhttp_settings_t t2_http_settings = {
    .on_message_begin = t2_http_on_message_begin,
    .on_url = t2_http_on_url,
    .on_status = t2_http_on_status,
    .on_header_field = t2_http_on_header_field,
    .on_header_value = t2_http_on_header_value,
    .on_chunk_extension_name = t2_http_on_chunk_extension,
    .on_chunk_extension_value = t2_http_on_chunk_extension,
    .on_headers_complete = t2_http_on_headers_complete,
    .on_body = t2_http_on_body,
    .on_message_complete = t2_http_on_message_complete,
    .on_chunk_header = t2_http_on_chunk_header,
    .on_chunk_complete = t2_http_on_chunk_complete,
};

/* --- methods --------------------------------------------------------------- */

static const struct {
    const char *name;
    void (*set)(llhttp_t *, int);
} t2_http_leniency[] = {
    { "kLenientHeaders", llhttp_set_lenient_headers },
    { "kLenientChunkedLength", llhttp_set_lenient_chunked_length },
    { "kLenientKeepAlive", llhttp_set_lenient_keep_alive },
    { "kLenientTransferEncoding", llhttp_set_lenient_transfer_encoding },
    { "kLenientVersion", llhttp_set_lenient_version },
    { "kLenientDataAfterClose", llhttp_set_lenient_data_after_close },
    { "kLenientOptionalLFAfterCR", llhttp_set_lenient_optional_lf_after_cr },
    { "kLenientOptionalCRLFAfterChunk", llhttp_set_lenient_optional_crlf_after_chunk },
    { "kLenientOptionalCRBeforeLF", llhttp_set_lenient_optional_cr_before_lf },
    { "kLenientSpacesAfterChunkSize", llhttp_set_lenient_spaces_after_chunk_size },
    /* Last, and in Node not part of "all". */
    { "kLenientHeaderValueRelaxed", llhttp_set_lenient_header_value_relaxed },
};

static t2_http_t *t2_http_of(JSContext *ctx, JSValue value) {
    return JS_GetOpaque2(ctx, value, t2_http_class_id);
}

/* initialize(type, maxHeaderBytes, lenientFlags) -> ready for a new connection */
static JSValue t2_http_initialize(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_http_t *s = t2_http_of(ctx, this_val);
    int32_t type;
    int64_t max_header_bytes;
    uint32_t flags;

    if (!s || JS_ToInt32(ctx, &type, argv[0]) || JS_ToInt64(ctx, &max_header_bytes, argv[1]) ||
        JS_ToUint32(ctx, &flags, argv[2])) {
        return JS_EXCEPTION;
    }

    if (s->data) {
        return JS_ThrowInternalError(ctx, "the parser is in use");
    }

    llhttp_init(&s->parser, type == HTTP_RESPONSE ? HTTP_RESPONSE : HTTP_REQUEST, &t2_http_settings);

    for (unsigned i = 0; i < T2_COUNTOF(t2_http_leniency); i++) {
        if (flags & (1u << i)) {
            t2_http_leniency[i].set(&s->parser, 1);
        }
    }

    t2_text_reset(s);
    s->header_bytes = 0;
    s->max_header_bytes = max_header_bytes;
    s->extension_bytes = 0;
    s->header_pairs = 0;
    s->max_header_pairs = -1;
    s->headers_completed = false;
    s->flushed = false;
    s->threw = false;
    s->released = false;

    /* Counted from here, so a peer that connects and says nothing times out
     * like one that stops half way. */
    s->received_data = false;
    s->message_start = uv_hrtime() / 1000000;

    return JS_UNDEFINED;
}

static JSValue t2_http_failure(JSContext *ctx, size_t taken, JSValue code, JSValue reason) {
    JSValue failure = JS_NewObject(ctx);

    JS_SetPropertyStr(ctx, failure, "bytesParsed", JS_NewInt64(ctx, taken));
    JS_SetPropertyStr(ctx, failure, "code", code);
    JS_SetPropertyStr(ctx, failure, "reason", reason);

    return failure;
}

/* Runs the parser over a buffer, or to the end of the connection when there is
 * none. Answers with the number of bytes taken, which falls short of the length
 * only when the connection has been upgraded, or with { bytesParsed, code,
 * reason } when the input is not HTTP. */
static JSValue t2_http_run(JSContext *ctx, JSValue this_val, t2_http_t *s, const char *data, size_t length) {
    JSValue outer_self = s->self;
    const char *outer_data = s->data;
    size_t outer_len = s->data_len;
    llhttp_errno_t err;
    size_t taken = length;

    s->self = this_val;
    s->data = data ? data : "";
    s->data_len = length;
    s->threw = false;

    err = data ? llhttp_execute(&s->parser, data, length) : llhttp_finish(&s->parser);

    if (err != HPE_OK) {
        const char *stopped = llhttp_get_error_pos(&s->parser);

        taken = data && stopped ? (size_t) (stopped - data) : 0;

        /* Not a pause so much as a way to stop early. */
        if (err == HPE_PAUSED_UPGRADE) {
            err = HPE_OK;
            llhttp_resume_after_upgrade(&s->parser);
        }
    }

    s->self = outer_self;
    s->data = outer_data;
    s->data_len = outer_len;

    if (s->threw) {
        return JS_EXCEPTION;
    }

    if (s->parser.upgrade || err == HPE_OK) {
        return data ? JS_NewInt64(ctx, taken) : JS_UNDEFINED;
    }

    const char *reason = llhttp_get_error_reason(&s->parser);
    const char *colon = err == HPE_USER && reason ? strchr(reason, ':') : NULL;

    return t2_http_failure(
        ctx, taken, colon ? JS_NewStringLen(ctx, reason, colon - reason) : JS_NewString(ctx, llhttp_errno_name(err)),
        JS_NewString(ctx, colon ? colon + 1 : reason ? reason : ""));
}

/* execute() from inside one of the parser's own callbacks. It happens: a socket
 * made of streams can be pushed the response while the 100 Continue before it is
 * being announced.
 *
 * llhttp keeps its place in the struct and goes on from there when a callback
 * returns, so a second parse on the same struct moves it, and it then reads past
 * the end of the word it was matching. The parse under way is therefore put
 * aside whole, and these bytes are read as messages of their own. They have to be
 * complete ones, since there is nowhere to keep half of one. */
static JSValue t2_http_run_inside(JSContext *ctx, JSValue this_val, t2_http_t *s, const char *data, size_t length) {
    t2_http_t outer = *s;

    llhttp_reset(&s->parser);
    s->data = NULL;
    s->text = NULL;
    s->text_cap = 0;
    s->message_start = 0;
    t2_text_reset(s);

    JSValue result = t2_http_run(ctx, this_val, s, data, length);
    bool unfinished = JS_IsNumber(result) && s->message_start != 0;

    js_free(ctx, s->text);
    outer.released = s->released;
    *s = outer;

    if (unfinished) {
        JS_FreeValue(ctx, result);

        return t2_http_failure(ctx, 0, JS_NewString(ctx, "HPE_REENTRANT_EXECUTE"),
                               JS_NewString(ctx, "Parser re-entered with part of a message"));
    }

    return result;
}

static JSValue t2_http_execute(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_http_t *s = t2_http_of(ctx, this_val);
    size_t length;

    if (!s) {
        return JS_EXCEPTION;
    }

    uint8_t *data = JS_GetUint8Array(ctx, &length, argv[0]);

    if (!data) {
        return JS_EXCEPTION;
    }

    /* The callbacks run JS, and what they run was handed pieces of this buffer. */
    t2_pin_t pin = { 0 };

    if (t2_pin_bytes(ctx, &pin, argv[0])) {
        return JS_EXCEPTION;
    }

    JSValue result = s->data ? t2_http_run_inside(ctx, this_val, s, (const char *) data, length)
                             : t2_http_run(ctx, this_val, s, (const char *) data, length);

    t2_unpin(ctx, &pin);

    return result;
}

static JSValue t2_http_finish(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_http_t *s = t2_http_of(ctx, this_val);

    return s ? t2_http_run(ctx, this_val, s, NULL, 0) : JS_EXCEPTION;
}

static JSValue t2_http_pause(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_http_t *s = t2_http_of(ctx, this_val);

    if (!s) {
        return JS_EXCEPTION;
    }

    llhttp_pause(&s->parser);

    return JS_UNDEFINED;
}

static JSValue t2_http_resume(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_http_t *s = t2_http_of(ctx, this_val);

    if (!s) {
        return JS_EXCEPTION;
    }

    llhttp_resume(&s->parser);

    return JS_UNDEFINED;
}

/* release() -> no more calls out, even from an execute() now under way. */
static JSValue t2_http_release(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_http_t *s = t2_http_of(ctx, this_val);

    if (!s) {
        return JS_EXCEPTION;
    }

    s->released = true;

    return JS_UNDEFINED;
}

/* age() -> how many ms ago the message now arriving began; -1 between messages. */
static JSValue t2_http_age(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_http_t *s = t2_http_of(ctx, this_val);

    if (!s) {
        return JS_EXCEPTION;
    }

    return JS_NewInt64(ctx, s->message_start ? (int64_t) (uv_hrtime() / 1000000 - s->message_start) : -1);
}

static JSValue t2_http_get_received(JSContext *ctx, JSValue this_val) {
    t2_http_t *s = t2_http_of(ctx, this_val);

    return s ? JS_NewBool(ctx, s->received_data) : JS_EXCEPTION;
}

static JSValue t2_http_get_headers_completed(JSContext *ctx, JSValue this_val) {
    t2_http_t *s = t2_http_of(ctx, this_val);

    return s ? JS_NewBool(ctx, s->headers_completed) : JS_EXCEPTION;
}

static const JSCFunctionListEntry t2_http_proto[] = {
    JS_CFUNC_DEF("initialize", 3, t2_http_initialize),
    JS_CFUNC_DEF("execute", 1, t2_http_execute),
    JS_CFUNC_DEF("finish", 0, t2_http_finish),
    JS_CFUNC_DEF("pause", 0, t2_http_pause),
    JS_CFUNC_DEF("resume", 0, t2_http_resume),
    JS_CFUNC_DEF("release", 0, t2_http_release),
    JS_CFUNC_DEF("age", 0, t2_http_age),
    JS_CGETSET_DEF("receivedData", t2_http_get_received, NULL),
    JS_CGETSET_DEF("headersCompleted", t2_http_get_headers_completed, NULL),
};

static void t2_http_finalizer(JSRuntime *rt, JSValue val) {
    t2_http_t *s = JS_GetOpaque(val, t2_http_class_id);

    if (s) {
        js_free_rt(rt, s->text);
        js_free_rt(rt, s);
    }
}

static JSClassDef t2_http_class = { "HTTPParser", .finalizer = t2_http_finalizer };

static JSValue t2_http_new(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_LOCAL(obj, ctx, JS_NewObjectClass(ctx, t2_http_class_id));

    if (JS_IsException(obj)) {
        return JS_EXCEPTION;
    }

    t2_http_t *s = js_mallocz(ctx, sizeof(*s));

    if (!s) {
        return JS_EXCEPTION;
    }

    s->ctx = ctx;
    s->self = JS_UNDEFINED;
    llhttp_init(&s->parser, HTTP_REQUEST, &t2_http_settings);
    JS_SetOpaque(obj, s);

    return JS_DupValue(ctx, obj);
}

void t2_register_http(JSContext *ctx, JSValue natives) {
    JSRuntime *rt = JS_GetRuntime(ctx);

    JS_NewClassID(rt, &t2_http_class_id);
    JS_NewClass(rt, t2_http_class_id, &t2_http_class);

    JSValue proto = JS_NewObject(ctx);

    JS_SetPropertyFunctionList(ctx, proto, t2_http_proto, T2_COUNTOF(t2_http_proto));

    JSValue http = JS_NewObjectProto(ctx, JS_NULL);
    JSValue constants = JS_NewObject(ctx);

#define T2_CONSTANT(name, value) JS_SetPropertyStr(ctx, constants, name, JS_NewInt32(ctx, value))
    T2_CONSTANT("REQUEST", HTTP_REQUEST);
    T2_CONSTANT("RESPONSE", HTTP_RESPONSE);
    T2_CONSTANT("kOnMessageBegin", T2_ON_MESSAGE_BEGIN);
    T2_CONSTANT("kOnHeaders", T2_ON_HEADERS);
    T2_CONSTANT("kOnHeadersComplete", T2_ON_HEADERS_COMPLETE);
    T2_CONSTANT("kOnBody", T2_ON_BODY);
    T2_CONSTANT("kOnMessageComplete", T2_ON_MESSAGE_COMPLETE);
    T2_CONSTANT("kOnExecute", T2_ON_EXECUTE);
    T2_CONSTANT("kOnTimeout", T2_ON_TIMEOUT);
    T2_CONSTANT("kOnBodyRange", T2_ON_BODY_RANGE);
    T2_CONSTANT("kLenientNone", 0);

    for (unsigned i = 0; i < T2_COUNTOF(t2_http_leniency); i++) {
        T2_CONSTANT(t2_http_leniency[i].name, 1 << i);
    }

    T2_CONSTANT("kLenientAll", (1 << (T2_COUNTOF(t2_http_leniency) - 1)) - 1);

    /* Indexed by the number llhttp gives a method. */
    JSValue methods = JS_NewArray(ctx);
    JSValue all_methods = JS_NewArray(ctx);
    uint32_t n = 0;

#define T2_METHOD(num, name, string) JS_SetPropertyUint32(ctx, methods, n++, JS_NewString(ctx, #string));
    HTTP_METHOD_MAP(T2_METHOD)
#undef T2_METHOD
#define T2_METHOD(num, name, string) JS_SetPropertyUint32(ctx, all_methods, num, JS_NewString(ctx, #string));
    HTTP_ALL_METHOD_MAP(T2_METHOD)
#undef T2_METHOD

    JS_SetPropertyStr(ctx, http, "parser", JS_NewCFunction(ctx, t2_http_new, "parser", 0));
    JS_SetPropertyStr(ctx, http, "prototype", JS_DupValue(ctx, proto));
    JS_SetPropertyStr(ctx, http, "constants", constants);
    JS_SetPropertyStr(ctx, http, "methods", methods);
    JS_SetPropertyStr(ctx, http, "allMethods", all_methods);
    JS_SetPropertyStr(ctx, natives, "http", http);

    JS_SetClassProto(ctx, t2_http_class_id, proto);
}
