/*
 * Tessel 2 runtime — digests, keyed digests, key derivation and random bytes,
 * behind node:crypto.
 *
 * mbedTLS does the arithmetic. What is here is the lifetime of a digest in
 * progress, and the one piece of work slow enough to leave the loop for:
 * PBKDF2, which goes to libuv's threadpool with copies of everything it reads.
 *
 * Digests are named as mbedTLS names them ("SHA256", "SHA3-256").
 * js/node/internal/crypto/binding.js knows what else OpenSSL answers to. A name
 * mbedTLS does not have gets null, not an exception: what Node says about it
 * depends on who asked.
 *
 * SPDX-License-Identifier: MIT
 */

#include "t2.h"

#include <errno.h>
#include <mbedtls/constant_time.h>
#include <mbedtls/hkdf.h>
#include <mbedtls/md.h>
#include <mbedtls/pkcs5.h>
#include <mbedtls/platform_util.h>
#include <psa/crypto.h>
#include <string.h>
#include <tjs.h>
#include <uv.h>

#ifdef __linux__
#include <sys/syscall.h>
#include <unistd.h>
#endif

/* Waits until the kernel has gathered enough to make random numbers from, which
 * it has for good a little while after booting. Until then /dev/urandom can be
 * guessed, and a key made from it would be no secret. */
int t2_crypto_ready(void) {
    static bool ready; /* the loop's thread is the only one that asks */

    if (ready) {
        return 0;
    }

#if defined(__linux__) && defined(SYS_getrandom)
    uint8_t byte;

    while (syscall(SYS_getrandom, &byte, sizeof(byte), 0) < 0 && errno == EINTR) {
    }
#endif

    ready = psa_crypto_init() == PSA_SUCCESS;

    return ready ? 0 : -1;
}

static JSValue t2_crypto_error(JSContext *ctx, int r) {
    return JS_ThrowInternalError(ctx, "mbedTLS error -0x%04x", (unsigned) -r);
}

/* The bytes of a Uint8Array, or NULL with an exception pending. An empty one may
 * have no memory behind it, which is not an error. */
static uint8_t *t2_bytes_of(JSContext *ctx, JSValue value, size_t *length) {
    static uint8_t none[1];
    uint8_t *bytes = t2_bytes(ctx, length, value);

    if (!bytes && !JS_HasException(ctx)) {
        *length = 0;

        return none;
    }

    return bytes;
}

/* A number of bytes that is also a sensible thing to allocate. */
static int t2_length_of(JSContext *ctx, JSValue value, size_t *length) {
    int64_t n;

    if (JS_ToInt64(ctx, &n, value)) {
        return -1;
    }

    if (n < 0 || n > INT32_MAX) {
        JS_ThrowRangeError(ctx, "length out of range");

        return -1;
    }

    *length = (size_t) n;

    return 0;
}

/* --- a digest in progress ------------------------------------------------------ */

typedef struct {
    mbedtls_md_context_t md;
    bool keyed; /* an HMAC */
    bool done;  /* the digest has been taken, and mbedTLS wants no more calls */
} t2_hash_t;

static JSClassID t2_hash_class_id;

static void t2_hash_finalizer(JSRuntime *rt, JSValue val) {
    t2_hash_t *h = JS_GetOpaque(val, t2_hash_class_id);

    if (h) {
        mbedtls_md_free(&h->md); /* which also wipes it */
        js_free_rt(rt, h);
    }
}

static JSClassDef t2_hash_class = { "T2Hash", .finalizer = t2_hash_finalizer };

/* A new, empty T2Hash in *out. The object owns it from the start, so that every
 * way out of the caller frees it. */
static JSValue t2_hash_new(JSContext *ctx, t2_hash_t **out) {
    JSValue obj = JS_NewObjectClass(ctx, t2_hash_class_id);

    if (JS_IsException(obj)) {
        return obj;
    }

    t2_hash_t *h = js_mallocz(ctx, sizeof(*h));

    if (!h) {
        JS_FreeValue(ctx, obj);

        return JS_EXCEPTION;
    }

    mbedtls_md_init(&h->md);
    JS_SetOpaque(obj, h);
    *out = h;

    return obj;
}

static t2_hash_t *t2_hash_of(JSContext *ctx, JSValue value) {
    t2_hash_t *h = JS_GetOpaque2(ctx, value, t2_hash_class_id);

    if (h && h->done) {
        JS_ThrowTypeError(ctx, "the digest has been taken");

        return NULL;
    }

    return h;
}

/* hash(name[, key]) -> T2Hash, or null for a digest mbedTLS does not have. With a
 * key it is an HMAC. */
static JSValue t2_crypto_hash(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_CSTRING(name, ctx, argv[0]);

    if (!name) {
        return JS_EXCEPTION;
    }

    const mbedtls_md_info_t *info = mbedtls_md_info_from_string(name);

    if (!info) {
        return JS_NULL;
    }

    t2_hash_t *h;
    T2_LOCAL(obj, ctx, t2_hash_new(ctx, &h));

    if (JS_IsException(obj)) {
        return JS_EXCEPTION;
    }

    h->keyed = !JS_IsUndefined(argv[1]);

    int r = mbedtls_md_setup(&h->md, info, h->keyed);

    if (r == 0 && h->keyed) {
        size_t length;
        const uint8_t *key = t2_bytes_of(ctx, argv[1], &length);

        if (!key) {
            return JS_EXCEPTION;
        }

        r = mbedtls_md_hmac_starts(&h->md, key, length);
    } else if (r == 0) {
        r = mbedtls_md_starts(&h->md);
    }

    return r ? t2_crypto_error(ctx, r) : JS_DupValue(ctx, obj);
}

/* update(bytes) */
static JSValue t2_hash_update(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_hash_t *h = t2_hash_of(ctx, this_val);
    size_t length;

    if (!h) {
        return JS_EXCEPTION;
    }

    const uint8_t *bytes = t2_bytes_of(ctx, argv[0], &length);

    if (!bytes) {
        return JS_EXCEPTION;
    }

    int r = h->keyed ? mbedtls_md_hmac_update(&h->md, bytes, length) : mbedtls_md_update(&h->md, bytes, length);

    return r ? t2_crypto_error(ctx, r) : JS_UNDEFINED;
}

/* digest() -> bytes, once */
static JSValue t2_hash_digest(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_hash_t *h = t2_hash_of(ctx, this_val);
    uint8_t out[MBEDTLS_MD_MAX_SIZE];

    if (!h) {
        return JS_EXCEPTION;
    }

    h->done = true;

    int r = h->keyed ? mbedtls_md_hmac_finish(&h->md, out) : mbedtls_md_finish(&h->md, out);

    if (r) {
        return t2_crypto_error(ctx, r);
    }

    JSValue bytes = JS_NewUint8ArrayCopy(ctx, out, mbedtls_md_get_size(mbedtls_md_info_from_ctx(&h->md)));

    mbedtls_platform_zeroize(out, sizeof(out));

    return bytes;
}

/* copy() -> T2Hash that has been fed the same. Not for an HMAC: mbedTLS copies
 * the digest's state and not the key's. */
static JSValue t2_hash_copy(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_hash_t *h = t2_hash_of(ctx, this_val);

    if (!h) {
        return JS_EXCEPTION;
    }

    if (h->keyed) {
        return JS_ThrowTypeError(ctx, "an HMAC cannot be copied");
    }

    t2_hash_t *copy;
    T2_LOCAL(obj, ctx, t2_hash_new(ctx, &copy));

    if (JS_IsException(obj)) {
        return JS_EXCEPTION;
    }

    int r = mbedtls_md_setup(&copy->md, mbedtls_md_info_from_ctx(&h->md), 0);

    if (r == 0) {
        r = mbedtls_md_clone(&copy->md, &h->md);
    }

    return r ? t2_crypto_error(ctx, r) : JS_DupValue(ctx, obj);
}

static const JSCFunctionListEntry t2_hash_proto[] = {
    JS_CFUNC_DEF("update", 1, t2_hash_update),
    JS_CFUNC_DEF("digest", 0, t2_hash_digest),
    JS_CFUNC_DEF("copy", 0, t2_hash_copy),
};

/* digest(name, bytes) -> bytes, or null for a digest mbedTLS does not have */
static JSValue t2_crypto_digest(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_CSTRING(name, ctx, argv[0]);
    uint8_t out[MBEDTLS_MD_MAX_SIZE];
    size_t length;

    if (!name) {
        return JS_EXCEPTION;
    }

    const mbedtls_md_info_t *info = mbedtls_md_info_from_string(name);

    if (!info) {
        return JS_NULL;
    }

    const uint8_t *bytes = t2_bytes_of(ctx, argv[1], &length);

    if (!bytes) {
        return JS_EXCEPTION;
    }

    int r = mbedtls_md(info, bytes, length, out);

    return r ? t2_crypto_error(ctx, r) : JS_NewUint8ArrayCopy(ctx, out, mbedtls_md_get_size(info));
}

/* digestSize(name) -> bytes in that digest, or 0 for one mbedTLS does not have */
static JSValue t2_crypto_digest_size(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_CSTRING(name, ctx, argv[0]);

    if (!name) {
        return JS_EXCEPTION;
    }

    const mbedtls_md_info_t *info = mbedtls_md_info_from_string(name);

    return JS_NewInt32(ctx, info ? mbedtls_md_get_size(info) : 0);
}

/* --- random bytes, and comparing secrets ----------------------------------------- */

/* random(bytes): fills them */
static JSValue t2_crypto_random(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    size_t length;
    uint8_t *bytes = t2_bytes_of(ctx, argv[0], &length);

    if (!bytes) {
        return JS_EXCEPTION;
    }

    if (t2_crypto_ready() != 0 || psa_generate_random(bytes, length) != PSA_SUCCESS) {
        return JS_ThrowInternalError(ctx, "no source of random numbers");
    }

    return JS_UNDEFINED;
}

/* equal(a, b) -> whether they are the same, in time that depends on their length
 * alone. The caller has checked that they are the same length. */
static JSValue t2_crypto_equal(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    size_t a_length;
    size_t b_length;
    const uint8_t *a = t2_bytes_of(ctx, argv[0], &a_length);

    if (!a) {
        return JS_EXCEPTION;
    }

    const uint8_t *b = t2_bytes_of(ctx, argv[1], &b_length);

    if (!b) {
        return JS_EXCEPTION;
    }

    if (a_length != b_length) {
        return JS_ThrowRangeError(ctx, "not the same length");
    }

    return JS_NewBool(ctx, mbedtls_ct_memcmp(a, b, a_length) == 0);
}

/* --- deriving keys ------------------------------------------------------------------ */

/* hkdf(name, key, salt, info, length) -> bytes, or null for a digest mbedTLS does
 * not have */
static JSValue t2_crypto_hkdf(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_CSTRING(name, ctx, argv[0]);
    size_t length;
    size_t key_length;
    size_t salt_length;
    size_t info_length;

    if (!name || t2_length_of(ctx, argv[4], &length)) {
        return JS_EXCEPTION;
    }

    const mbedtls_md_info_t *md = mbedtls_md_info_from_string(name);

    if (!md) {
        return JS_NULL;
    }

    T2_ARRAY(uint8_t, out, ctx, length + 1);

    if (!out) {
        return JS_EXCEPTION;
    }

    /* None of these runs JS, so the three pointers are good together. */
    const uint8_t *key = t2_bytes_of(ctx, argv[1], &key_length);
    const uint8_t *salt = key ? t2_bytes_of(ctx, argv[2], &salt_length) : NULL;
    const uint8_t *info = salt ? t2_bytes_of(ctx, argv[3], &info_length) : NULL;

    if (!info) {
        return JS_EXCEPTION;
    }

    int r = length ? mbedtls_hkdf(md, salt, salt_length, key, key_length, info, info_length, out, length) : 0;
    JSValue bytes = r ? t2_crypto_error(ctx, r) : JS_NewUint8ArrayCopy(ctx, out, length);

    mbedtls_platform_zeroize(out, length);

    return bytes;
}

/* PBKDF2 away from the loop. It reads nothing JS can reach: the password and the
 * salt are copies, which is also why nothing needs pinning. */
typedef struct {
    uv_work_t req;
    JSContext *ctx;
    JSValue callback;
    mbedtls_md_type_t type;
    uint32_t iterations;
    uint8_t *password;
    size_t password_length;
    uint8_t *salt;
    size_t salt_length;
    uint8_t *out;
    size_t out_length;
    int result;
} t2_kdf_req_t;

static void t2_kdf_req_free(t2_kdf_req_t *kr) {
    JSContext *ctx = kr->ctx;

    if (kr->password) {
        mbedtls_platform_zeroize(kr->password, kr->password_length);
    }

    if (kr->out) {
        mbedtls_platform_zeroize(kr->out, kr->out_length);
    }

    JS_FreeValue(ctx, kr->callback);
    js_free(ctx, kr->password);
    js_free(ctx, kr->salt);
    js_free(ctx, kr->out);
    js_free(ctx, kr);
}

/* Runs on a threadpool thread, or on the loop's for the synchronous form. */
static void t2_kdf_work(uv_work_t *req) {
    t2_kdf_req_t *kr = (t2_kdf_req_t *) req;

    kr->result = mbedtls_pkcs5_pbkdf2_hmac_ext(kr->type, kr->password, kr->password_length, kr->salt, kr->salt_length,
                                               kr->iterations, (uint32_t) kr->out_length, kr->out);
}

/* callback(error, bytes) */
static void t2_kdf_after(uv_work_t *req, int status) {
    t2_kdf_req_t *kr = (t2_kdf_req_t *) req;
    JSContext *ctx = kr->ctx;

    /* Cancelled means the loop is closing, and there is nobody to tell. */
    if (status == 0) {
        JSValue args[2] = { JS_UNDEFINED, JS_UNDEFINED };

        if (kr->result) {
            args[0] = JS_NewInt32(ctx, kr->result);
        } else {
            args[1] = JS_NewUint8ArrayCopy(ctx, kr->out, kr->out_length);
        }

        t2_call(ctx, kr->callback, 2, args, "a crypto callback");
    }

    t2_kdf_req_free(kr);
}

/* A copy of a Uint8Array's bytes that outlives it, or NULL with an exception
 * pending. Never NULL for an empty one. */
static uint8_t *t2_bytes_copy(JSContext *ctx, JSValue value, size_t *length) {
    const uint8_t *bytes = t2_bytes_of(ctx, value, length);

    if (!bytes) {
        return NULL;
    }

    uint8_t *copy = js_malloc(ctx, *length + 1);

    if (copy) {
        memcpy(copy, bytes, *length);
    }

    return copy;
}

/* pbkdf2(name, password, salt, iterations, length[, callback]) -> bytes, or null
 * for a digest mbedTLS does not have. With a callback the work is done on the
 * threadpool and the answer is undefined. */
static JSValue t2_crypto_pbkdf2(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_CSTRING(name, ctx, argv[0]);
    uint32_t iterations;
    size_t length;

    if (!name || JS_ToUint32(ctx, &iterations, argv[3]) || t2_length_of(ctx, argv[4], &length)) {
        return JS_EXCEPTION;
    }

    const mbedtls_md_info_t *md = mbedtls_md_info_from_string(name);

    if (!md) {
        return JS_NULL;
    }

    t2_kdf_req_t *kr = js_mallocz(ctx, sizeof(*kr));

    if (!kr) {
        return JS_EXCEPTION;
    }

    kr->ctx = ctx;
    kr->callback = JS_DupValue(ctx, argv[5]);
    kr->type = mbedtls_md_get_type(md);
    kr->iterations = iterations;
    kr->out_length = length;
    kr->password = t2_bytes_copy(ctx, argv[1], &kr->password_length);
    kr->salt = kr->password ? t2_bytes_copy(ctx, argv[2], &kr->salt_length) : NULL;
    kr->out = kr->salt ? js_mallocz(ctx, length + 1) : NULL;

    if (!kr->out) {
        t2_kdf_req_free(kr);

        return JS_EXCEPTION;
    }

    if (JS_IsFunction(ctx, argv[5])) {
        int r = uv_queue_work(TJS_GetLoop(TJS_GetRuntime(ctx)), &kr->req, t2_kdf_work, t2_kdf_after);

        if (r) {
            t2_kdf_req_free(kr);

            return t2_throw_uv(ctx, r, "uv_queue_work", NULL);
        }

        return JS_UNDEFINED; /* t2_kdf_after frees it */
    }

    t2_kdf_work(&kr->req);

    JSValue bytes = kr->result ? t2_crypto_error(ctx, kr->result) : JS_NewUint8ArrayCopy(ctx, kr->out, kr->out_length);

    t2_kdf_req_free(kr);

    return bytes;
}

static const JSCFunctionListEntry t2_crypto_module[] = {
    JS_CFUNC_DEF("hash", 2, t2_crypto_hash),
    JS_CFUNC_DEF("digest", 2, t2_crypto_digest),
    JS_CFUNC_DEF("digestSize", 1, t2_crypto_digest_size),
    JS_CFUNC_DEF("random", 1, t2_crypto_random),
    JS_CFUNC_DEF("equal", 2, t2_crypto_equal),
    JS_CFUNC_DEF("hkdf", 5, t2_crypto_hkdf),
    JS_CFUNC_DEF("pbkdf2", 6, t2_crypto_pbkdf2),
};

void t2_register_crypto(JSContext *ctx, JSValue natives) {
    JSRuntime *rt = JS_GetRuntime(ctx);
    JSValue proto = JS_NewObject(ctx);
    JSValue crypto = JS_NewObjectProto(ctx, JS_NULL);

    JS_NewClassID(rt, &t2_hash_class_id);
    JS_NewClass(rt, t2_hash_class_id, &t2_hash_class);
    JS_SetPropertyFunctionList(ctx, proto, t2_hash_proto, T2_COUNTOF(t2_hash_proto));
    JS_SetClassProto(ctx, t2_hash_class_id, proto);

    JS_SetPropertyFunctionList(ctx, crypto, t2_crypto_module, T2_COUNTOF(t2_crypto_module));
    JS_SetPropertyStr(ctx, natives, "crypto", crypto);
}
