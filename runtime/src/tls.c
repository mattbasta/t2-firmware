/*
 * Tessel 2 runtime — TLS primitives.
 *
 * mbedTLS for node:tls, as two objects. A context is what a SecureContext holds:
 * certificates, keys, whom to trust, ticket keys. A session is one connection,
 * and it has no socket: encrypted bytes are put in with feed() and taken out
 * with take(), and everything else is a step in between. Which socket they come
 * from is up to runtime/js/node/internal/tls/handle.js.
 *
 * mbedTLS offers callbacks for choosing a certificate, a protocol or a stored
 * session in the middle of a handshake. Node lets JS make those choices, and
 * asynchronously, which the callbacks cannot wait for. So JS reads the
 * ClientHello itself and makes them before mbedTLS sees it. The other reason to
 * do it that way: nothing in this file calls JS, so nothing JS does can happen
 * in the middle of it (runtime/docs/c-rules.md, rule 5).
 *
 * Verifying the peer's certificate never ends a handshake here. It is recorded,
 * problems() reports it, and JS must look before it says the connection is
 * secure, which is how Node does it.
 *
 * SPDX-License-Identifier: MIT
 */

#include "t2.h"

#include <cacert.h>
#include <errno.h>
#include <mbedtls/asn1.h>
#include <mbedtls/base64.h>
#include <mbedtls/constant_time.h>
#include <mbedtls/md.h>
#include <mbedtls/pem.h>
#include <mbedtls/pk.h>
#include <mbedtls/platform_util.h>
#include <mbedtls/psa_util.h>
#include <mbedtls/ssl.h>
#include <mbedtls/ssl_ciphersuites.h>
#include <mbedtls/ssl_ticket.h>
#include <mbedtls/x509_crl.h>
#include <mbedtls/x509_crt.h>
#include <psa/crypto.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifdef __linux__
#include <sys/syscall.h>
#include <unistd.h>
#endif

/* What one TLS record can hold. */
#define T2_TLS_MAX_PLAINTEXT 16384

/* More certificates than this and mbedTLS gives up on a chain. */
#define T2_TLS_MAX_DEPTH (MBEDTLS_X509_MAX_INTERMEDIATE_CA + 2)

/* One certificate for each type of key, and there are only RSA and EC. */
#define T2_TLS_MAX_IDENTITIES 4

/* What handshake() and read() say when they have no bytes to give. mbedTLS's
 * error codes are negative. */
enum { T2_TLS_WANT = 0, T2_TLS_DONE = 1, T2_TLS_NEW_SESSION = 2 };

/* One of our own among mbedTLS's MBEDTLS_X509_BADCERT_ flags: there are
 * revocation lists, and none from whoever issued this certificate. mbedTLS lets
 * that go. OpenSSL does not, and a program that gave us lists wants them used. */
#define T2_TLS_NO_CRL 0x40000000u

/* And where OpenSSL looks for a root, and finds only what somebody else issued. */
#define T2_TLS_NO_ROOT 0x20000000u

/* --- the root certificates --------------------------------------------------- */

/* Parsing all of them takes the board a noticeable time and over a megabyte, to
 * use one or two. So what is kept is where each one is, and by whose name. */
typedef struct {
    uint32_t subject; /* a hash of the name, encoded */
    uint32_t offset;  /* of its base64 in tjs_cacert_pem */
    uint32_t length;
} t2_root_t;

static t2_root_t *t2_roots;
static size_t t2_root_count;

static uint32_t t2_hash_bytes(const uint8_t *bytes, size_t length) {
    uint32_t hash = 2166136261u;

    for (size_t i = 0; i < length; i++) {
        hash = (hash ^ bytes[i]) * 16777619u;
    }

    return hash;
}

/* The subject's name, still encoded, in a certificate. 0 on success. */
static int t2_der_subject(uint8_t *der, size_t length, const uint8_t **name, size_t *name_length) {
    uint8_t *p = der;
    const uint8_t *end = der + length;
    size_t len;

    /* Certificate, then TBSCertificate. */
    for (int i = 0; i < 2; i++) {
        if (mbedtls_asn1_get_tag(&p, end, &len, MBEDTLS_ASN1_CONSTRUCTED | MBEDTLS_ASN1_SEQUENCE)) {
            return -1;
        }
    }

    /* version [0], which is optional, then serial, algorithm, issuer, validity. */
    if (end - p > 0 && *p == (MBEDTLS_ASN1_CONTEXT_SPECIFIC | MBEDTLS_ASN1_CONSTRUCTED)) {
        if (mbedtls_asn1_get_tag(&p, end, &len, *p)) {
            return -1;
        }

        p += len;
    }

    static const uint8_t before[] = {
        MBEDTLS_ASN1_INTEGER,
        MBEDTLS_ASN1_CONSTRUCTED | MBEDTLS_ASN1_SEQUENCE,
        MBEDTLS_ASN1_CONSTRUCTED | MBEDTLS_ASN1_SEQUENCE,
        MBEDTLS_ASN1_CONSTRUCTED | MBEDTLS_ASN1_SEQUENCE,
    };

    for (size_t i = 0; i < T2_COUNTOF(before); i++) {
        if (mbedtls_asn1_get_tag(&p, end, &len, before[i])) {
            return -1;
        }

        p += len;
    }

    uint8_t *start = p;

    if (mbedtls_asn1_get_tag(&p, end, &len, MBEDTLS_ASN1_CONSTRUCTED | MBEDTLS_ASN1_SEQUENCE)) {
        return -1;
    }

    *name = start;
    *name_length = (size_t) (p - start) + len;

    return 0;
}

/* One root, decoded, for the caller to free(). */
static uint8_t *t2_root_der(const t2_root_t *root, size_t *length) {
    const uint8_t *text = (const uint8_t *) tjs_cacert_pem + root->offset;
    uint8_t *der = malloc(root->length);

    if (der && mbedtls_base64_decode(der, root->length, length, text, root->length)) {
        free(der);
        der = NULL;
    }

    return der;
}

static int t2_roots_load(void) {
    static const char begin[] = "-----BEGIN CERTIFICATE-----";
    static const char end[] = "-----END CERTIFICATE-----";
    size_t capacity = 0;

    if (t2_roots) {
        return 0;
    }

    for (const char *at = tjs_cacert_pem; (at = strstr(at, begin)); at++) {
        capacity++;
    }

    t2_root_t *roots = calloc(capacity ? capacity : 1, sizeof(*roots));

    if (!roots) {
        return -1;
    }

    size_t count = 0;

    for (const char *at = tjs_cacert_pem; count < capacity && (at = strstr(at, begin));) {
        const char *body = at + sizeof(begin) - 1;
        const char *stop = strstr(body, end);

        if (!stop) {
            break;
        }

        t2_root_t root = { 0, (uint32_t) (body - tjs_cacert_pem), (uint32_t) (stop - body) };
        size_t length = 0, name_length;
        const uint8_t *name;
        uint8_t *der = t2_root_der(&root, &length);

        if (der && t2_der_subject(der, length, &name, &name_length) == 0) {
            root.subject = t2_hash_bytes(name, name_length);
            roots[count++] = root;
        }

        free(der);
        at = stop;
    }

    t2_roots = roots;
    t2_root_count = count;

    return 0;
}

/* Adds the roots that could have issued `child`, or all of them, to a list. */
static int t2_roots_add(const mbedtls_x509_crt *child, mbedtls_x509_crt *list) {
    if (t2_roots_load()) {
        return MBEDTLS_ERR_X509_ALLOC_FAILED;
    }

    uint32_t wanted = child ? t2_hash_bytes(child->issuer_raw.p, child->issuer_raw.len) : 0;

    for (size_t i = 0; i < t2_root_count; i++) {
        if (child && t2_roots[i].subject != wanted) {
            continue;
        }

        size_t length = 0;
        uint8_t *der = t2_root_der(&t2_roots[i], &length);
        int r = der ? mbedtls_x509_crt_parse_der(list, der, length) : MBEDTLS_ERR_X509_ALLOC_FAILED;

        free(der);

        if (r == MBEDTLS_ERR_X509_ALLOC_FAILED) {
            return r;
        }
    }

    return 0;
}

static bool t2_same_name(const mbedtls_x509_buf *a, const mbedtls_x509_buf *b) {
    return a->len == b->len && memcmp(a->p, b->p, a->len) == 0;
}

/* By name, and by the number of the key where both say it: two issuers can have
 * one name. */
static bool t2_is_issuer(const mbedtls_x509_crt *issuer, const mbedtls_x509_crt *child) {
    const mbedtls_x509_buf *has = &issuer->subject_key_id;
    const mbedtls_x509_buf *wants = &child->authority_key_id.keyIdentifier;

    return t2_same_name(&issuer->subject_raw, &child->issuer_raw) &&
        (has->len == 0 || wants->len == 0 || (has->len == wants->len && memcmp(has->p, wants->p, has->len) == 0));
}

/* --- contexts ---------------------------------------------------------------- */

typedef struct {
    mbedtls_x509_crt chain; /* the certificate itself, then its issuers */
    mbedtls_pk_context key;
    bool has_chain;
    bool has_key;
} t2_identity_t;

/* Counted, not referenced as a JS value: a session uses the certificates in
 * here until it is freed, and a garbage collector that frees both at once does
 * not promise to free the session first. */
typedef struct {
    int refs;
    mbedtls_x509_crt ca;
    mbedtls_x509_crl crl;
    bool has_ca;
    bool has_crl;
    bool use_roots;

    t2_identity_t identities[T2_TLS_MAX_IDENTITIES];
    uint32_t identity_count;

    mbedtls_ssl_ticket_context ticket;
    uint8_t ticket_secret[48]; /* Node's ticket keys, for t2_tls_bind() */
    bool has_ticket;
} t2_tls_ctx_t;

static JSClassID t2_tls_ctx_class_id;
static JSClassID t2_tls_class_id;

static void t2_tls_ctx_release(t2_tls_ctx_t *c) {
    if (--c->refs > 0) {
        return;
    }

    for (uint32_t i = 0; i < c->identity_count; i++) {
        mbedtls_x509_crt_free(&c->identities[i].chain);
        mbedtls_pk_free(&c->identities[i].key);
    }

    mbedtls_x509_crt_free(&c->ca);
    mbedtls_x509_crl_free(&c->crl);
    mbedtls_ssl_ticket_free(&c->ticket);
    mbedtls_platform_zeroize(c->ticket_secret, sizeof(c->ticket_secret));
    free(c);
}

static void t2_tls_ctx_finalizer(JSRuntime *rt, JSValue val) {
    t2_tls_ctx_t *c = JS_GetOpaque(val, t2_tls_ctx_class_id);

    if (c) {
        t2_tls_ctx_release(c);
    }
}

static JSClassDef t2_tls_ctx_class = { "T2TlsContext", .finalizer = t2_tls_ctx_finalizer };

static t2_tls_ctx_t *t2_tls_ctx_of(JSContext *ctx, JSValue value) {
    return JS_GetOpaque2(ctx, value, t2_tls_ctx_class_id);
}

/* Waits until the kernel has gathered enough to make random numbers from, which
 * it has for good a little while after booting. Until then /dev/urandom can be
 * guessed, and a key made from it would be no secret. */
static psa_status_t t2_crypto_ready(void) {
#if defined(__linux__) && defined(SYS_getrandom)
    uint8_t byte;

    while (syscall(SYS_getrandom, &byte, sizeof(byte), 0) < 0 && errno == EINTR) {
    }
#endif

    return psa_crypto_init();
}

/* context() */
static JSValue t2_tls_new_ctx(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_LOCAL(obj, ctx, JS_NewObjectClass(ctx, t2_tls_ctx_class_id));

    if (JS_IsException(obj)) {
        return JS_EXCEPTION;
    }

    if (t2_crypto_ready() != PSA_SUCCESS) {
        return JS_ThrowInternalError(ctx, "no source of random numbers");
    }

    t2_tls_ctx_t *c = calloc(1, sizeof(*c));

    if (!c) {
        return JS_ThrowOutOfMemory(ctx);
    }

    c->refs = 1;
    mbedtls_x509_crt_init(&c->ca);
    mbedtls_x509_crl_init(&c->crl);
    mbedtls_ssl_ticket_init(&c->ticket);
    JS_SetOpaque(obj, c);

    return JS_DupValue(ctx, obj);
}

/* A certificate, key or list as mbedTLS wants it: PEM has to end in a NUL that
 * is counted, and DER must not. Zeroed when it is freed, as it may be a key. */
typedef struct {
    uint8_t *data;
    size_t length;
} t2_credential_t;

static void t2_credential_end(t2_credential_t *c) {
    if (c->data) {
        mbedtls_platform_zeroize(c->data, c->length);
        free(c->data);
    }
}

static int t2_credential_get(JSContext *ctx, JSValue value, t2_credential_t *out) {
    size_t length;
    const uint8_t *bytes = JS_GetUint8Array(ctx, &length, value);

    if (!bytes) {
        return -1;
    }

    if (length > 1024 * 1024) {
        JS_ThrowRangeError(ctx, "too large to be a certificate or key");

        return -1;
    }

    out->data = malloc(length + 1);

    if (!out->data) {
        JS_ThrowOutOfMemory(ctx);

        return -1;
    }

    memcpy(out->data, bytes, length);
    out->data[length] = 0;
    out->length = length;

    if (strstr((const char *) out->data, "-----BEGIN ")) {
        out->length++;
    }

    return 0;
}

static t2_identity_t *t2_identity_add(JSContext *ctx, t2_tls_ctx_t *c) {
    if (c->identity_count == T2_TLS_MAX_IDENTITIES) {
        JS_ThrowRangeError(ctx, "too many certificates and keys");

        return NULL;
    }

    t2_identity_t *identity = &c->identities[c->identity_count++];

    mbedtls_x509_crt_init(&identity->chain);
    mbedtls_pk_init(&identity->key);

    return identity;
}

/* setCert(bytes) -> 0, or mbedTLS's error. A certificate, with the ones that
 * lead from it to a root after it. Replaces one for the same type of key. */
static JSValue t2_tls_ctx_set_cert(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_ctx_t *c = t2_tls_ctx_of(ctx, this_val);
    T2_CLEANUP(t2_credential_end) t2_credential_t pem = { 0 };

    if (!c || t2_credential_get(ctx, argv[0], &pem)) {
        return JS_EXCEPTION;
    }

    /* A session may be using the identities that are here, so none is changed
     * once it has both halves. */
    if (c->refs > 1) {
        return JS_ThrowTypeError(ctx, "the context is in use");
    }

    mbedtls_x509_crt chain;

    mbedtls_x509_crt_init(&chain);

    int r = mbedtls_x509_crt_parse(&chain, pem.data, pem.length);

    /* A positive result counts the ones it could not parse. */
    if (r != 0 || chain.raw.len == 0) {
        mbedtls_x509_crt_free(&chain);

        return JS_NewInt32(ctx, r < 0 ? r : MBEDTLS_ERR_X509_INVALID_FORMAT);
    }

    t2_identity_t *identity = NULL;

    for (uint32_t i = 0; i < c->identity_count && !identity; i++) {
        t2_identity_t *each = &c->identities[i];

        if (mbedtls_pk_get_type(each->has_chain ? &each->chain.pk : &each->key) == mbedtls_pk_get_type(&chain.pk)) {
            identity = each;
        }
    }

    if (!identity && !(identity = t2_identity_add(ctx, c))) {
        mbedtls_x509_crt_free(&chain);

        return JS_EXCEPTION;
    }

    mbedtls_x509_crt_free(&identity->chain);
    identity->chain = chain; /* moved: nothing in it points to itself */
    identity->has_chain = true;

    return JS_NewInt32(ctx, 0);
}

/* setKey(bytes, passphrase | null) -> 0, or mbedTLS's error, which is
 * PK_TYPE_MISMATCH for a key that is not the certificate's. */
static JSValue t2_tls_ctx_set_key(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_ctx_t *c = t2_tls_ctx_of(ctx, this_val);
    T2_CLEANUP(t2_credential_end) t2_credential_t pem = { 0 };
    T2_CLEANUP(t2_credential_end) t2_credential_t pass = { 0 };

    if (!c || (!JS_IsNull(argv[1]) && t2_credential_get(ctx, argv[1], &pass)) ||
        t2_credential_get(ctx, argv[0], &pem)) {
        return JS_EXCEPTION;
    }

    if (c->refs > 1) {
        return JS_ThrowTypeError(ctx, "the context is in use");
    }

    mbedtls_pk_context key;

    mbedtls_pk_init(&key);

    int r = mbedtls_pk_parse_key(&key, pem.data, pem.length, pass.data, pass.length,
                                 mbedtls_psa_get_random, MBEDTLS_PSA_RANDOM_STATE);
    t2_identity_t *identity = NULL;
    bool certificates = false;

    for (uint32_t i = 0; r == 0 && i < c->identity_count && !identity; i++) {
        t2_identity_t *each = &c->identities[i];

        if (!each->has_chain) {
            if (mbedtls_pk_get_type(&each->key) == mbedtls_pk_get_type(&key)) {
                identity = each;
            }

            continue;
        }

        certificates = true;

        if (mbedtls_pk_check_pair(&each->chain.pk, &key, mbedtls_psa_get_random, MBEDTLS_PSA_RANDOM_STATE) == 0) {
            identity = each;
        }
    }

    if (r == 0 && !identity && certificates) {
        r = MBEDTLS_ERR_PK_TYPE_MISMATCH;
    }

    if (r != 0) {
        mbedtls_pk_free(&key);

        return JS_NewInt32(ctx, r);
    }

    if (!identity && !(identity = t2_identity_add(ctx, c))) {
        mbedtls_pk_free(&key);

        return JS_EXCEPTION;
    }

    mbedtls_pk_free(&identity->key);
    identity->key = key;
    identity->has_key = true;

    return JS_NewInt32(ctx, 0);
}

/* addCA(bytes) -> how many certificates there were, or mbedTLS's error. What
 * cannot be parsed in a list that has others is left out, as OpenSSL does. */
static JSValue t2_tls_ctx_add_ca(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_ctx_t *c = t2_tls_ctx_of(ctx, this_val);
    T2_CLEANUP(t2_credential_end) t2_credential_t pem = { 0 };

    if (!c || t2_credential_get(ctx, argv[0], &pem)) {
        return JS_EXCEPTION;
    }

    if (c->refs > 1) {
        return JS_ThrowTypeError(ctx, "the context is in use");
    }

    int r = mbedtls_x509_crt_parse(&c->ca, pem.data, pem.length);

    if (r < 0) {
        return JS_NewInt32(ctx, r);
    }

    c->has_ca = c->ca.raw.len > 0;

    return JS_NewInt32(ctx, 1);
}

/* addCRL(bytes) -> 0, or mbedTLS's error */
static JSValue t2_tls_ctx_add_crl(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_ctx_t *c = t2_tls_ctx_of(ctx, this_val);
    T2_CLEANUP(t2_credential_end) t2_credential_t pem = { 0 };

    if (!c || t2_credential_get(ctx, argv[0], &pem)) {
        return JS_EXCEPTION;
    }

    if (c->refs > 1) {
        return JS_ThrowTypeError(ctx, "the context is in use");
    }

    int r = mbedtls_x509_crl_parse(&c->crl, pem.data, pem.length);

    c->has_crl = c->has_crl || r == 0;

    return JS_NewInt32(ctx, r);
}

/* useRoots(): also trust the certificates that came with the runtime. */
static JSValue t2_tls_ctx_use_roots(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_ctx_t *c = t2_tls_ctx_of(ctx, this_val);

    if (!c) {
        return JS_EXCEPTION;
    }

    c->use_roots = true;

    return JS_UNDEFINED;
}

/* setTicketKeys(bytes, lifetime) -> 0, or mbedTLS's error. The 48 bytes are
 * Node's. mbedTLS has a name from them, and the last 32 as its key. */
static JSValue t2_tls_ctx_set_ticket_keys(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_ctx_t *c = t2_tls_ctx_of(ctx, this_val);
    uint32_t lifetime;
    size_t length;

    if (!c || JS_ToUint32(ctx, &lifetime, argv[1])) {
        return JS_EXCEPTION;
    }

    const uint8_t *keys = JS_GetUint8Array(ctx, &length, argv[0]);

    if (!keys) {
        return JS_EXCEPTION;
    }

    if (length != 48) {
        return JS_ThrowRangeError(ctx, "ticket keys must be 48 bytes");
    }

    int r = 0;

    if (!c->has_ticket) {
        r = mbedtls_ssl_ticket_setup(&c->ticket, mbedtls_psa_get_random, MBEDTLS_PSA_RANDOM_STATE,
                                     MBEDTLS_CIPHER_AES_256_GCM, lifetime);
        c->has_ticket = r == 0;
    }

    if (r == 0) {
        r = mbedtls_ssl_ticket_rotate(&c->ticket, keys, 4, keys + 16, 32, lifetime);
        memcpy(c->ticket_secret, keys, sizeof(c->ticket_secret));
    }

    return JS_NewInt32(ctx, r);
}

static JSValue t2_new_bytes(JSContext *ctx, const uint8_t *bytes, size_t length) {
    return JS_NewUint8ArrayCopy(ctx, bytes, length);
}

static JSValue t2_der_list(JSContext *ctx, const mbedtls_x509_crt *crt) {
    JSValue list = JS_NewArray(ctx);

    for (uint32_t i = 0; crt && crt->raw.len > 0; crt = crt->next) {
        JS_SetPropertyUint32(ctx, list, i++, t2_new_bytes(ctx, crt->raw.p, crt->raw.len));
    }

    return list;
}

/* certificates() -> each certificate of the first identity, as DER */
static JSValue t2_tls_ctx_certificates(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_ctx_t *c = t2_tls_ctx_of(ctx, this_val);

    if (!c) {
        return JS_EXCEPTION;
    }

    return t2_der_list(ctx, c->identity_count > 0 ? &c->identities[0].chain : NULL);
}

/* issuers(der) -> the certificates this context trusts that have the name of the
 * given one's issuer, as DER */
static JSValue t2_tls_ctx_issuers(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_ctx_t *c = t2_tls_ctx_of(ctx, this_val);
    size_t length;

    if (!c) {
        return JS_EXCEPTION;
    }

    const uint8_t *der = JS_GetUint8Array(ctx, &length, argv[0]);

    if (!der) {
        return JS_EXCEPTION;
    }

    mbedtls_x509_crt child, found;

    mbedtls_x509_crt_init(&child);
    mbedtls_x509_crt_init(&found);

    JSValue list = JS_UNDEFINED;

    if (mbedtls_x509_crt_parse_der(&child, der, length) == 0) {
        for (const mbedtls_x509_crt *ca = &c->ca; ca && ca->raw.len > 0; ca = ca->next) {
            if (t2_same_name(&ca->subject_raw, &child.issuer_raw)) {
                mbedtls_x509_crt_parse_der(&found, ca->raw.p, ca->raw.len);
            }
        }

        if (c->use_roots) {
            t2_roots_add(&child, &found);
        }

        list = t2_der_list(ctx, &found);
    }

    mbedtls_x509_crt_free(&child);
    mbedtls_x509_crt_free(&found);

    return list;
}

/* A certificate that came without its issuers is sent with those that are in the
 * `ca` list, as OpenSSL does it. Servers are set up that way by accident and
 * clients that know only the root depend on it. */
static int t2_identity_complete(const t2_tls_ctx_t *c, t2_identity_t *identity) {
    if (!identity->has_chain || identity->chain.next) {
        return 0;
    }

    const mbedtls_x509_crt *last = &identity->chain;

    for (int depth = 0; depth < T2_TLS_MAX_DEPTH && !t2_same_name(&last->issuer_raw, &last->subject_raw); depth++) {
        const mbedtls_x509_crt *issuer = &c->ca;

        while (issuer && !(issuer->raw.len > 0 && t2_is_issuer(issuer, last))) {
            issuer = issuer->next;
        }

        if (!issuer) {
            break;
        }

        int r = mbedtls_x509_crt_parse_der(&identity->chain, issuer->raw.p, issuer->raw.len);

        if (r != 0) {
            return r;
        }

        last = issuer;
    }

    return 0;
}

/* Whether what `crt` was issued by, and so on, ends at a certificate that issued
 * itself, going by those this context trusts. */
static bool t2_ends_at_root(const t2_tls_ctx_t *c, const mbedtls_x509_crt *crt) {
    for (int depth = 0; depth < T2_TLS_MAX_DEPTH; depth++) {
        if (t2_same_name(&crt->issuer_raw, &crt->subject_raw)) {
            return true;
        }

        const mbedtls_x509_crt *issuer = &c->ca;

        while (issuer && !(issuer->raw.len > 0 && t2_is_issuer(issuer, crt))) {
            issuer = issuer->next;
        }

        if (!issuer) {
            mbedtls_x509_crt found;

            mbedtls_x509_crt_init(&found);

            bool root = c->use_roots && t2_roots_add(crt, &found) == 0 && found.raw.len > 0;

            mbedtls_x509_crt_free(&found);

            return root;
        }

        crt = issuer;
    }

    return false;
}

/* --- sessions ---------------------------------------------------------------- */

/* Bytes on their way in or out. */
typedef struct {
    uint8_t *data;
    size_t start;
    size_t end;
    size_t capacity;
} t2_queue_t;

static int t2_queue_put(t2_queue_t *q, const uint8_t *bytes, size_t length) {
    size_t used = q->end - q->start;

    if (length > SIZE_MAX / 4 - used) {
        return -1;
    }

    if (length > q->capacity - q->end) {
        /* To the front, so that a queue which is never quite empty does not
         * grow for ever. When it has to grow, by half of what is in it, so that
         * a lot of small pieces are not copied over and over. */
        if (used + length > q->capacity) {
            size_t capacity = used + length + used / 2;
            uint8_t *data = malloc(capacity);

            if (!data) {
                return -1;
            }

            if (used > 0) {
                memcpy(data, q->data + q->start, used);
            }

            free(q->data);
            q->data = data;
            q->capacity = capacity;
        } else {
            memmove(q->data, q->data + q->start, used);
        }

        q->start = 0;
        q->end = used;
    }

    if (length > 0) {
        memcpy(q->data + q->end, bytes, length);
        q->end += length;
    }

    return 0;
}

static void t2_queue_free(t2_queue_t *q) {
    free(q->data);
    memset(q, 0, sizeof(*q));
}

typedef struct {
    /* A server can have a certificate, and clients it trusts, for each name it
     * goes by. The rest is the same for all. They are often one context. */
    t2_tls_ctx_t *tickets;
    t2_tls_ctx_t *identity;
    t2_tls_ctx_t *trust;

    mbedtls_ssl_context ssl;
    mbedtls_ssl_config conf;
    bool open; /* ssl and conf are in use */
    bool failed; /* mbedTLS does not say what it does after an error */

    t2_queue_t in;
    t2_queue_t out;

    /* What conf only points to. */
    int *ciphers;
    uint16_t *groups;
    uint16_t *sigalgs;
    uint8_t *alpn;
    const char **alpn_list;

    /* For a server: what a session is good for (see t2_tls_bind). */
    uint8_t *binding;
    size_t binding_length;

    bool partial; /* trust need not go back to a root */
    bool full; /* a certificate was exchanged, so nothing was resumed */

    /* What was wrong with each certificate, the peer's own first. */
    uint32_t flags[T2_TLS_MAX_DEPTH];

    /* Issued by the same name it was issued to. */
    bool self_issued[T2_TLS_MAX_DEPTH];
    uint32_t depth;

    /* For a server that keeps sessions in JS: the one JS found for the client,
     * and the one mbedTLS made. Saved as mbedtls_ssl_session_save does it. */
    uint8_t *stored;
    size_t stored_length;
    int32_t timeout; /* in seconds */
    uint8_t *issued;
    size_t issued_length;
    uint8_t issued_id[32];
    size_t issued_id_length;
} t2_tls_t;

static void t2_tls_close(t2_tls_t *s) {
    if (s->open) {
        s->open = false;
        mbedtls_ssl_free(&s->ssl);
        mbedtls_ssl_config_free(&s->conf);
    }

    t2_queue_free(&s->in);
    t2_queue_free(&s->out);

    free(s->ciphers);
    free(s->groups);
    free(s->sigalgs);
    free(s->alpn);
    free(s->alpn_list);
    free(s->binding);
    free(s->stored);
    free(s->issued);
    s->ciphers = NULL;
    s->groups = NULL;
    s->sigalgs = NULL;
    s->alpn = NULL;
    s->alpn_list = NULL;
    s->binding = NULL;
    s->stored = NULL;
    s->issued = NULL;

    /* Last, because the config pointed into it. */
    t2_tls_ctx_t **contexts[] = { &s->tickets, &s->identity, &s->trust };

    for (size_t i = 0; i < T2_COUNTOF(contexts); i++) {
        if (*contexts[i]) {
            t2_tls_ctx_release(*contexts[i]);
            *contexts[i] = NULL;
        }
    }
}

static void t2_tls_finalizer(JSRuntime *rt, JSValue val) {
    t2_tls_t *s = JS_GetOpaque(val, t2_tls_class_id);

    if (s) {
        t2_tls_close(s);
        free(s);
    }
}

static JSClassDef t2_tls_class = { "T2Tls", .finalizer = t2_tls_finalizer };

/* For a session that has not been closed. */
static t2_tls_t *t2_tls_of(JSContext *ctx, JSValue value) {
    t2_tls_t *s = JS_GetOpaque2(ctx, value, t2_tls_class_id);

    if (s && !s->open) {
        JS_ThrowTypeError(ctx, "the TLS session is closed");

        return NULL;
    }

    return s;
}

static int t2_tls_bio_send(void *opaque, const unsigned char *bytes, size_t length) {
    t2_tls_t *s = opaque;

    return t2_queue_put(&s->out, bytes, length) ? MBEDTLS_ERR_SSL_ALLOC_FAILED : (int) length;
}

static int t2_tls_bio_recv(void *opaque, unsigned char *bytes, size_t length) {
    t2_tls_t *s = opaque;
    size_t waiting = s->in.end - s->in.start;

    if (waiting == 0) {
        return MBEDTLS_ERR_SSL_WANT_READ;
    }

    if (length > waiting) {
        length = waiting;
    }

    memcpy(bytes, s->in.data + s->in.start, length);
    s->in.start += length;

    if (s->in.start == s->in.end) {
        s->in.start = 0;
        s->in.end = 0;
    }

    return (int) length;
}

/* Records what mbedTLS found, and changes nothing. Called from the root down. */
static int t2_tls_verify_cb(void *opaque, mbedtls_x509_crt *crt, int depth, uint32_t *flags) {
    t2_tls_t *s = opaque;

    if (depth >= 0 && depth < T2_TLS_MAX_DEPTH) {
        bool listed = !s->trust->has_crl;

        for (const mbedtls_x509_crl *crl = &s->trust->crl; !listed && crl && crl->raw.len > 0; crl = crl->next) {
            listed = t2_same_name(&crl->issuer_raw, &crt->issuer_raw);
        }

        s->flags[depth] = *flags | (listed ? 0 : T2_TLS_NO_CRL);

        /* mbedTLS stops at anything it was told to trust. OpenSSL wants that to
         * be a root, unless it was told otherwise. */
        if (s->depth == 0 && !s->partial && !(*flags & MBEDTLS_X509_BADCERT_NOT_TRUSTED) &&
            !t2_ends_at_root(s->trust, crt)) {
            s->flags[depth] |= T2_TLS_NO_ROOT;
        }

        s->self_issued[depth] = t2_same_name(&crt->issuer_raw, &crt->subject_raw);

        if ((uint32_t) depth >= s->depth) {
            s->depth = (uint32_t) depth + 1;
        }
    }

    return 0;
}

/* Whoever could have issued `child`. mbedTLS frees the list, and checks that one
 * of them really did. */
static int t2_tls_ca_cb(void *opaque, const mbedtls_x509_crt *child, mbedtls_x509_crt **candidates) {
    const t2_tls_ctx_t *c = opaque;
    mbedtls_x509_crt *list = calloc(1, sizeof(*list));

    *candidates = NULL;

    if (!list) {
        return MBEDTLS_ERR_X509_ALLOC_FAILED;
    }

    mbedtls_x509_crt_init(list);

    int r = t2_roots_add(child, list);

    for (const mbedtls_x509_crt *ca = &c->ca; r == 0 && ca && ca->raw.len > 0; ca = ca->next) {
        r = mbedtls_x509_crt_parse_der(list, ca->raw.p, ca->raw.len);
    }

    if (r != 0 || list->raw.len == 0) {
        mbedtls_x509_crt_free(list);
        free(list);

        return r;
    }

    *candidates = list;

    return 0;
}

/* What a server seals in a ticket says nothing of the name the client asked for,
 * or whether it had to show a certificate, and a session from one of those is
 * not good for another: whoever is let in under one name would be under all. So
 * every ticket has a code at the end, which only its own circumstances give. */
static int t2_tls_bind(const t2_tls_t *s, const uint8_t secret[48], const uint8_t *bytes, size_t length,
                       uint8_t code[32]) {
    mbedtls_md_context_t md;

    mbedtls_md_init(&md);

    int r = mbedtls_md_setup(&md, mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), 1);

    if (r == 0) {
        r = mbedtls_md_hmac_starts(&md, secret, 48);
    }

    /* The ticket first, as its length is in it and the binding's is not. */
    if (r == 0) {
        r = mbedtls_md_hmac_update(&md, bytes, length);
    }

    if (r == 0 && s->binding_length > 0) {
        r = mbedtls_md_hmac_update(&md, s->binding, s->binding_length);
    }

    if (r == 0) {
        r = mbedtls_md_hmac_finish(&md, code);
    }

    mbedtls_md_free(&md);

    return r;
}

#define T2_TLS_CODE 16 /* of the 32 bytes */

static int t2_tls_ticket_write(void *opaque, const mbedtls_ssl_session *session, unsigned char *start,
                               const unsigned char *end, size_t *length, uint32_t *lifetime) {
    const t2_tls_t *s = opaque;
    uint8_t code[32];

    *length = 0;

    if (end - start < T2_TLS_CODE) {
        return MBEDTLS_ERR_SSL_BUFFER_TOO_SMALL;
    }

    int r = mbedtls_ssl_ticket_write(&s->tickets->ticket, session, start, end - T2_TLS_CODE, length, lifetime);

    if (r == 0) {
        r = t2_tls_bind(s, s->tickets->ticket_secret, start, *length, code);
    }

    if (r == 0) {
        memcpy(start + *length, code, T2_TLS_CODE);
        *length += T2_TLS_CODE;
    } else {
        *length = 0;
    }

    return r;
}

static int t2_tls_ticket_parse(void *opaque, mbedtls_ssl_session *session, unsigned char *bytes, size_t length) {
    const t2_tls_t *s = opaque;
    uint8_t code[32];

    if (length <= T2_TLS_CODE) {
        return MBEDTLS_ERR_SSL_INVALID_MAC;
    }

    length -= T2_TLS_CODE;

    /* Not one of ours, or not for this. Either way there is a full handshake. */
    if (t2_tls_bind(s, s->tickets->ticket_secret, bytes, length, code) ||
        mbedtls_ct_memcmp(code, bytes + length, T2_TLS_CODE) != 0) {
        return MBEDTLS_ERR_SSL_INVALID_MAC;
    }

    return mbedtls_ssl_ticket_parse(&s->tickets->ticket, session, bytes, length);
}

/* For sessions that JS keeps. It is trusted with them, so there is no secret:
 * servers that share a store have to agree. */
static const uint8_t t2_no_secret[48];

static int t2_tls_cache_get(void *opaque, const unsigned char *id, size_t id_length, mbedtls_ssl_session *session) {
    t2_tls_t *s = opaque;

    uint8_t code[32];
    size_t length = s->stored_length;

    if (!s->stored || length <= T2_TLS_CODE) {
        return MBEDTLS_ERR_SSL_CACHE_ENTRY_NOT_FOUND;
    }

    length -= T2_TLS_CODE;

    if (t2_tls_bind(s, t2_no_secret, s->stored, length, code) ||
        memcmp(code, s->stored + length, T2_TLS_CODE) != 0) {
        return MBEDTLS_ERR_SSL_CACHE_ENTRY_NOT_FOUND;
    }

    /* mbedTLS checks that it is the session the client asked for, and leaves how
     * old it is to the cache. */
    int r = mbedtls_ssl_session_load(session, s->stored, length);

    if (r == 0 && difftime(time(NULL), session->MBEDTLS_PRIVATE(start)) > s->timeout) {
        mbedtls_ssl_session_free(session);
        mbedtls_ssl_session_init(session);
        r = MBEDTLS_ERR_SSL_CACHE_ENTRY_NOT_FOUND;
    }

    return r;
}

/* With room for `extra` more at the end. */
static int t2_session_bytes(const mbedtls_ssl_session *session, uint8_t **bytes, size_t *length, size_t extra) {
    size_t needed = 0;
    int r = mbedtls_ssl_session_save(session, NULL, 0, &needed);

    if (r != MBEDTLS_ERR_SSL_BUFFER_TOO_SMALL) {
        return r != 0 ? r : MBEDTLS_ERR_SSL_INTERNAL_ERROR;
    }

    *bytes = malloc(needed + extra);

    if (!*bytes) {
        return MBEDTLS_ERR_SSL_ALLOC_FAILED;
    }

    r = mbedtls_ssl_session_save(session, *bytes, needed, length);

    if (r != 0) {
        free(*bytes);
        *bytes = NULL;
    }

    return r;
}

static int t2_tls_cache_set(void *opaque, const unsigned char *id, size_t id_length,
                            const mbedtls_ssl_session *session) {
    t2_tls_t *s = opaque;

    if (s->issued || id_length > sizeof(s->issued_id)) {
        return 0;
    }

    uint8_t code[32];
    int r = t2_session_bytes(session, &s->issued, &s->issued_length, T2_TLS_CODE);

    if (r == 0 && (r = t2_tls_bind(s, t2_no_secret, s->issued, s->issued_length, code)) != 0) {
        free(s->issued);
        s->issued = NULL;
    }

    if (r == 0) {
        memcpy(s->issued + s->issued_length, code, T2_TLS_CODE);
        s->issued_length += T2_TLS_CODE;
        memcpy(s->issued_id, id, id_length);
        s->issued_id_length = id_length;
    }

    return r;
}

/* A list of 16-bit numbers, with a zero after the last. NULL with an exception
 * pending; *out is NULL for an array that is not there. */
static int t2_tls_numbers(JSContext *ctx, JSValue options, const char *name, uint16_t **out) {
    T2_LOCAL(array, ctx, JS_GetPropertyStr(ctx, options, name));

    *out = NULL;

    if (JS_IsException(array)) {
        return -1;
    }

    if (JS_IsUndefined(array)) {
        return 0;
    }

    uint32_t count;
    T2_LOCAL(length, ctx, JS_GetPropertyStr(ctx, array, "length"));

    if (JS_ToUint32(ctx, &count, length)) {
        return -1;
    }

    if (count > 256) {
        JS_ThrowRangeError(ctx, "too many %s", name);

        return -1;
    }

    uint16_t *numbers = calloc(count + 1, sizeof(*numbers));

    if (!numbers) {
        JS_ThrowOutOfMemory(ctx);

        return -1;
    }

    for (uint32_t i = 0; i < count; i++) {
        uint32_t number;
        T2_LOCAL(item, ctx, JS_GetPropertyUint32(ctx, array, i));

        if (JS_ToUint32(ctx, &number, item)) {
            free(numbers);

            return -1;
        }

        numbers[i] = (uint16_t) number;
    }

    *out = numbers;

    return 0;
}

static int t2_tls_int(JSContext *ctx, JSValue options, const char *name, int32_t *out) {
    T2_LOCAL(value, ctx, JS_GetPropertyStr(ctx, options, name));

    return JS_ToInt32(ctx, out, value);
}

/* A copy of some bytes, or NULL if the option is not there. */
static int t2_tls_bytes(JSContext *ctx, JSValue options, const char *name, uint8_t **out, size_t *length) {
    T2_LOCAL(value, ctx, JS_GetPropertyStr(ctx, options, name));

    *out = NULL;
    *length = 0;

    if (JS_IsException(value)) {
        return -1;
    }

    if (JS_IsUndefined(value)) {
        return 0;
    }

    const uint8_t *bytes = JS_GetUint8Array(ctx, length, value);

    if (!bytes) {
        return -1;
    }

    *out = malloc(*length + 1);

    if (!*out) {
        JS_ThrowOutOfMemory(ctx);

        return -1;
    }

    memcpy(*out, bytes, *length);
    (*out)[*length] = 0;

    return 0;
}

/* Turns the protocol names as they are sent, each after its length, into the
 * list of strings mbedTLS wants, in place. */
static int t2_tls_alpn(t2_tls_t *s, size_t length) {
    size_t count = 0;

    for (size_t at = 0; at < length; at += 1u + s->alpn[at]) {
        if (s->alpn[at] == 0 || s->alpn[at] >= length - at || memchr(s->alpn + at + 1, 0, s->alpn[at])) {
            return MBEDTLS_ERR_SSL_BAD_INPUT_DATA;
        }

        count++;
    }

    if (count == 0) {
        return 0;
    }

    s->alpn_list = calloc(count + 1, sizeof(*s->alpn_list));

    if (!s->alpn_list) {
        return MBEDTLS_ERR_SSL_ALLOC_FAILED;
    }

    for (size_t at = 0, i = 0; i < count; i++) {
        size_t next = at + 1u + s->alpn[at];

        s->alpn_list[i] = (const char *) s->alpn + at + 1;
        s->alpn[at] = 0; /* ends the one before */
        at = next;
    }

    return mbedtls_ssl_conf_alpn_protocols(&s->conf, s->alpn_list);
}

/* What JS decided about a session. Read in full before any of it is used. */
typedef struct {
    int32_t server;
    int32_t request_cert;
    int32_t min_version;
    int32_t max_version;
    int32_t tickets;
    int32_t server_order;
    int32_t cache;
    int32_t partial;
    size_t alpn_length;
    uint8_t *servername;
    size_t servername_length;
} t2_tls_options_t;

static void t2_tls_options_end(t2_tls_options_t *o) {
    free(o->servername);
}

static int t2_tls_configure(t2_tls_t *s, const t2_tls_options_t *o) {
    t2_tls_ctx_t *c = s->trust;
    int r = mbedtls_ssl_config_defaults(&s->conf, o->server ? MBEDTLS_SSL_IS_SERVER : MBEDTLS_SSL_IS_CLIENT,
                                        MBEDTLS_SSL_TRANSPORT_STREAM, MBEDTLS_SSL_PRESET_DEFAULT);

    if (r != 0) {
        return r;
    }

    mbedtls_ssl_conf_rng(&s->conf, mbedtls_psa_get_random, MBEDTLS_PSA_RANDOM_STATE);
    mbedtls_ssl_conf_min_tls_version(&s->conf, (mbedtls_ssl_protocol_version) o->min_version);
    mbedtls_ssl_conf_max_tls_version(&s->conf, (mbedtls_ssl_protocol_version) o->max_version);

    /* OPTIONAL is "check it, tell me, and go on". A server that did not ask for
     * a certificate is not sent one. */
    mbedtls_ssl_conf_authmode(&s->conf, o->server && !o->request_cert ? MBEDTLS_SSL_VERIFY_NONE
                                                                      : MBEDTLS_SSL_VERIFY_OPTIONAL);
    mbedtls_ssl_conf_verify(&s->conf, t2_tls_verify_cb, s);

    /* mbedTLS does not look at revocation lists when it asks for issuers, so
     * with one of those the roots have all been parsed (see session()). */
    if (c->use_roots && !c->has_crl) {
        mbedtls_ssl_conf_ca_cb(&s->conf, t2_tls_ca_cb, c);
    } else if (c->has_ca) {
        mbedtls_ssl_conf_ca_chain(&s->conf, &c->ca, c->has_crl ? &c->crl : NULL);
    }

    for (uint32_t i = 0; i < s->identity->identity_count; i++) {
        t2_identity_t *identity = &s->identity->identities[i];

        if (identity->has_chain && identity->has_key &&
            (r = mbedtls_ssl_conf_own_cert(&s->conf, &identity->chain, &identity->key)) != 0) {
            return r;
        }
    }

    if (s->ciphers) {
        mbedtls_ssl_conf_ciphersuites(&s->conf, s->ciphers);
    }

    if (s->groups) {
        mbedtls_ssl_conf_groups(&s->conf, s->groups);
    }

    if (s->sigalgs) {
        mbedtls_ssl_conf_sig_algs(&s->conf, s->sigalgs);
    }

    if (s->alpn && (r = t2_tls_alpn(s, o->alpn_length)) != 0) {
        return r;
    }

    if (o->server) {
        mbedtls_ssl_conf_preference_order(&s->conf, o->server_order ? MBEDTLS_SSL_SRV_CIPHERSUITE_ORDER_SERVER
                                                                    : MBEDTLS_SSL_SRV_CIPHERSUITE_ORDER_CLIENT);

        if (o->tickets && s->tickets->has_ticket) {
            mbedtls_ssl_conf_session_tickets_cb(&s->conf, t2_tls_ticket_write, t2_tls_ticket_parse, s);
        }

        /* A TLS 1.3 ticket of mbedTLS's does not have the client's certificate
         * in it, so a client that has to have one could not be told from one
         * that does not. */
        mbedtls_ssl_conf_new_session_tickets(&s->conf, o->request_cert ? 0 : 2); /* OpenSSL's number */

        if (o->cache) {
            mbedtls_ssl_conf_session_cache(&s->conf, s, t2_tls_cache_get, t2_tls_cache_set);
        }
    } else {
        mbedtls_ssl_conf_session_tickets(&s->conf, o->tickets ? MBEDTLS_SSL_SESSION_TICKETS_ENABLED
                                                              : MBEDTLS_SSL_SESSION_TICKETS_DISABLED);
        mbedtls_ssl_conf_tls13_enable_signal_new_session_tickets(
            &s->conf, MBEDTLS_SSL_TLS1_3_SIGNAL_NEW_SESSION_TICKETS_ENABLED);
    }

    if ((r = mbedtls_ssl_setup(&s->ssl, &s->conf)) != 0) {
        return r;
    }

    mbedtls_ssl_set_bio(&s->ssl, s, t2_tls_bio_send, t2_tls_bio_recv, NULL);

    /* Also said when there is none: mbedTLS wants to know that it was not
     * forgotten. */
    return o->server ? 0 : mbedtls_ssl_set_hostname(&s->ssl, (const char *) o->servername);
}

/* session(tickets, identity, trust, options) -> a session, or mbedTLS's error.
 * The first three are contexts: whose ticket keys to use, whose certificates,
 * and whose lists of what to trust. */
static JSValue t2_tls_new(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_LOCAL(obj, ctx, JS_NewObjectClass(ctx, t2_tls_class_id));
    JSValue options = argv[3];
    t2_tls_ctx_t *tickets = t2_tls_ctx_of(ctx, argv[0]);
    t2_tls_ctx_t *identity = tickets ? t2_tls_ctx_of(ctx, argv[1]) : NULL;
    t2_tls_ctx_t *trust = identity ? t2_tls_ctx_of(ctx, argv[2]) : NULL;

    if (!trust || JS_IsException(obj)) {
        return JS_EXCEPTION;
    }

    t2_tls_t *s = calloc(1, sizeof(*s));

    if (!s) {
        return JS_ThrowOutOfMemory(ctx);
    }

    JS_SetOpaque(obj, s); /* which frees it, whatever happens below */

    T2_CLEANUP(t2_tls_options_end) t2_tls_options_t o = { 0 };
    uint16_t *ciphers = NULL;

    if (t2_tls_int(ctx, options, "server", &o.server) ||
        t2_tls_int(ctx, options, "requestCert", &o.request_cert) ||
        t2_tls_int(ctx, options, "minVersion", &o.min_version) ||
        t2_tls_int(ctx, options, "maxVersion", &o.max_version) ||
        t2_tls_int(ctx, options, "tickets", &o.tickets) ||
        t2_tls_int(ctx, options, "serverOrder", &o.server_order) ||
        t2_tls_int(ctx, options, "cache", &o.cache) ||
        t2_tls_int(ctx, options, "timeout", &s->timeout) ||
        t2_tls_bytes(ctx, options, "servername", &o.servername, &o.servername_length) ||
        t2_tls_int(ctx, options, "partial", &o.partial) ||
        t2_tls_bytes(ctx, options, "binding", &s->binding, &s->binding_length) ||
        t2_tls_bytes(ctx, options, "alpn", &s->alpn, &o.alpn_length) ||
        t2_tls_bytes(ctx, options, "stored", &s->stored, &s->stored_length) ||
        t2_tls_numbers(ctx, options, "groups", &s->groups) ||
        t2_tls_numbers(ctx, options, "sigalgs", &s->sigalgs) ||
        t2_tls_numbers(ctx, options, "ciphers", &ciphers)) {
        return JS_EXCEPTION;
    }

    if (ciphers) {
        size_t count = 0;

        while (ciphers[count] != 0) {
            count++;
        }

        s->ciphers = calloc(count + 1, sizeof(*s->ciphers));

        for (size_t i = 0; s->ciphers && i < count; i++) {
            s->ciphers[i] = ciphers[i];
        }

        free(ciphers);

        if (!s->ciphers) {
            return JS_ThrowOutOfMemory(ctx);
        }
    }

    /* Before these are shared with a session, which would be using the lists
     * this adds to. */
    if (trust->use_roots && trust->has_crl && trust->refs == 1) {
        if (t2_roots_add(NULL, &trust->ca)) {
            return JS_ThrowOutOfMemory(ctx);
        }

        trust->has_ca = true;
        trust->use_roots = false;
    }

    for (uint32_t i = 0; i < identity->identity_count && identity->refs == 1; i++) {
        if (t2_identity_complete(identity, &identity->identities[i])) {
            return JS_ThrowOutOfMemory(ctx);
        }
    }

    s->tickets = tickets;
    s->identity = identity;
    s->trust = trust;
    s->partial = o.partial;
    tickets->refs++;
    identity->refs++;
    trust->refs++;
    mbedtls_ssl_init(&s->ssl);
    mbedtls_ssl_config_init(&s->conf);
    s->open = true;

    int r = t2_tls_configure(s, &o);

    return r != 0 ? JS_NewInt32(ctx, r) : JS_DupValue(ctx, obj);
}

/* feed(bytes): encrypted bytes from the peer. */
static JSValue t2_tls_feed(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_t *s = t2_tls_of(ctx, this_val);
    size_t length;

    if (!s) {
        return JS_EXCEPTION;
    }

    const uint8_t *bytes = JS_GetUint8Array(ctx, &length, argv[0]);

    if (!bytes) {
        return JS_EXCEPTION;
    }

    return t2_queue_put(&s->in, bytes, length) ? JS_ThrowOutOfMemory(ctx) : JS_UNDEFINED;
}

/* take() -> encrypted bytes for the peer, or null */
static JSValue t2_tls_take(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_t *s = t2_tls_of(ctx, this_val);

    if (!s) {
        return JS_EXCEPTION;
    }

    if (s->out.start == s->out.end) {
        return JS_NULL;
    }

    JSValue bytes = t2_new_bytes(ctx, s->out.data + s->out.start, s->out.end - s->out.start);

    t2_queue_free(&s->out);

    return bytes;
}

/* An error is the end of a session: mbedTLS leaves open what it does if it is
 * used after one. */
static int t2_tls_result(t2_tls_t *s, int r) {
    if (r == MBEDTLS_ERR_SSL_WANT_READ || r == MBEDTLS_ERR_SSL_WANT_WRITE) {
        return T2_TLS_WANT;
    }

    if (r < 0) {
        s->failed = true;
    }

    return r;
}

/* handshake() -> DONE, WANT, or mbedTLS's error */
static JSValue t2_tls_handshake(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_t *s = t2_tls_of(ctx, this_val);
    int r = 0;

    if (!s) {
        return JS_EXCEPTION;
    }

    if (s->failed) {
        return JS_NewInt32(ctx, MBEDTLS_ERR_SSL_BAD_INPUT_DATA);
    }

    /* What mbedtls_ssl_handshake() does, and watching it go by. A resumed
     * handshake, in either version, has no certificate from the server. A server
     * has tickets to send after it is "over", which would otherwise wait for it
     * to read something, and be too late if it closes the connection first. */
    while (r == 0 && s->ssl.MBEDTLS_PRIVATE(state) != MBEDTLS_SSL_HANDSHAKE_OVER) {
        s->full = s->full || s->ssl.MBEDTLS_PRIVATE(state) == MBEDTLS_SSL_SERVER_CERTIFICATE;
        r = mbedtls_ssl_handshake_step(&s->ssl);
    }

    return JS_NewInt32(ctx, r == 0 ? T2_TLS_DONE : t2_tls_result(s, r));
}

/* read() -> decrypted bytes, or DONE at the end of them, WANT, NEW_SESSION when
 * the server sent something session() can save, or mbedTLS's error */
static JSValue t2_tls_read(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_t *s = t2_tls_of(ctx, this_val);

    if (!s) {
        return JS_EXCEPTION;
    }

    if (s->failed || !mbedtls_ssl_is_handshake_over(&s->ssl)) {
        return JS_NewInt32(ctx, MBEDTLS_ERR_SSL_BAD_INPUT_DATA);
    }

    size_t available = mbedtls_ssl_get_bytes_avail(&s->ssl);

    if (available == 0) {
        /* Reading nothing decrypts the next record and says how long it is, so
         * that what JS gets is the size of what came. */
        int r;

        /* "Nothing to read" is also what it says when it has found a message
         * that is not data, such as a session ticket, and not dealt with it yet.
         * It means it only when it has taken all there was and has nothing left
         * to do. Each turn does one of the two. */
        do {
            r = mbedtls_ssl_read(&s->ssl, NULL, 0);
        } while (r == MBEDTLS_ERR_SSL_WANT_READ &&
                 (s->in.start != s->in.end || s->ssl.MBEDTLS_PRIVATE(state) != MBEDTLS_SSL_HANDSHAKE_OVER));

        available = r == 0 ? mbedtls_ssl_get_bytes_avail(&s->ssl) : 0;

        if (r == MBEDTLS_ERR_SSL_PEER_CLOSE_NOTIFY) {
            return JS_NewInt32(ctx, T2_TLS_DONE);
        }

        if (r == MBEDTLS_ERR_SSL_RECEIVED_NEW_SESSION_TICKET) {
            return JS_NewInt32(ctx, T2_TLS_NEW_SESSION);
        }

        if (r != 0) {
            return JS_NewInt32(ctx, t2_tls_result(s, r));
        }

        if (available == 0) {
            return t2_new_bytes(ctx, NULL, 0);
        }
    }

    if (available > T2_TLS_MAX_PLAINTEXT) {
        available = T2_TLS_MAX_PLAINTEXT;
    }

    uint8_t *bytes = malloc(available);

    if (!bytes) {
        return JS_ThrowOutOfMemory(ctx);
    }

    int r = mbedtls_ssl_read(&s->ssl, bytes, available);
    JSValue result = r > 0 ? t2_new_bytes(ctx, bytes, (size_t) r) : JS_NewInt32(ctx, t2_tls_result(s, r));

    free(bytes);

    return result;
}

/* write(bytes, fragment) -> 0 when all of it is ready to take(), or mbedTLS's
 * error. No record holds more than `fragment` bytes. */
static JSValue t2_tls_write(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_t *s = t2_tls_of(ctx, this_val);
    uint32_t fragment;
    size_t length;

    if (!s || JS_ToUint32(ctx, &fragment, argv[1])) {
        return JS_EXCEPTION;
    }

    const uint8_t *bytes = JS_GetUint8Array(ctx, &length, argv[0]);

    if (!bytes) {
        return JS_EXCEPTION;
    }

    /* Converting the fragment can have run JS, which can have closed this. */
    if (!s->open || s->failed || fragment == 0 || !mbedtls_ssl_is_handshake_over(&s->ssl)) {
        return JS_NewInt32(ctx, MBEDTLS_ERR_SSL_BAD_INPUT_DATA);
    }

    while (length > 0) {
        int r = mbedtls_ssl_write(&s->ssl, bytes, length < fragment ? length : fragment);

        if (r <= 0) {
            /* The queue never refuses, so there is nothing to wait for. */
            s->failed = true;

            return JS_NewInt32(ctx, r < 0 ? r : MBEDTLS_ERR_SSL_INTERNAL_ERROR);
        }

        bytes += r;
        length -= (size_t) r;
    }

    return JS_NewInt32(ctx, 0);
}

/* closeNotify(): tells the peer that nothing follows. */
static JSValue t2_tls_close_notify(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_t *s = t2_tls_of(ctx, this_val);

    if (!s) {
        return JS_EXCEPTION;
    }

    if (!s->failed && mbedtls_ssl_is_handshake_over(&s->ssl)) {
        mbedtls_ssl_close_notify(&s->ssl);
    }

    return JS_UNDEFINED;
}

/* close(): frees everything now, which is some 40 KB, and not when the garbage
 * collector gets to it. Can be called twice. */
static JSValue t2_tls_free(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_t *s = JS_GetOpaque2(ctx, this_val, t2_tls_class_id);

    if (!s) {
        return JS_EXCEPTION;
    }

    t2_tls_close(s);

    return JS_UNDEFINED;
}

/* resume(bytes) -> 0, or mbedTLS's error. For a client, before handshake(): a
 * session that saveSession() returned. */
static JSValue t2_tls_resume(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_t *s = t2_tls_of(ctx, this_val);
    size_t length;

    if (!s) {
        return JS_EXCEPTION;
    }

    const uint8_t *bytes = JS_GetUint8Array(ctx, &length, argv[0]);

    if (!bytes) {
        return JS_EXCEPTION;
    }

    mbedtls_ssl_session session;

    mbedtls_ssl_session_init(&session);

    int r = mbedtls_ssl_session_load(&session, bytes, length);

    if (r == 0) {
        r = mbedtls_ssl_set_session(&s->ssl, &session);
    }

    mbedtls_ssl_session_free(&session);

    return JS_NewInt32(ctx, r);
}

/* saveSession() -> bytes, or null if there is none to save. Each session the
 * server sends can be saved once. */
static JSValue t2_tls_save_session(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_t *s = t2_tls_of(ctx, this_val);

    if (!s) {
        return JS_EXCEPTION;
    }

    if (!mbedtls_ssl_is_handshake_over(&s->ssl)) {
        return JS_NULL;
    }

    mbedtls_ssl_session session;
    uint8_t *bytes = NULL;
    size_t length = 0;

    mbedtls_ssl_session_init(&session);

    if (mbedtls_ssl_get_session(&s->ssl, &session) == 0) {
        t2_session_bytes(&session, &bytes, &length, 0);
    }

    mbedtls_ssl_session_free(&session);

    JSValue result = bytes ? t2_new_bytes(ctx, bytes, length) : JS_NULL;

    if (bytes) {
        mbedtls_platform_zeroize(bytes, length);
        free(bytes);
    }

    return result;
}

/* issued() -> [id, bytes], what a server with its sessions in JS has to store,
 * or null */
static JSValue t2_tls_issued(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_t *s = t2_tls_of(ctx, this_val);

    if (!s) {
        return JS_EXCEPTION;
    }

    if (!s->issued) {
        return JS_NULL;
    }

    JSValue pair = JS_NewArray(ctx);

    JS_SetPropertyUint32(ctx, pair, 0, t2_new_bytes(ctx, s->issued_id, s->issued_id_length));
    JS_SetPropertyUint32(ctx, pair, 1, t2_new_bytes(ctx, s->issued, s->issued_length));

    return pair;
}

/* problems() -> [flags, [flags, selfIssued], ...]: mbedTLS's verdict, then each
 * certificate's, the peer's own first. All zeroes is the only good answer. The
 * first is all there is for a session that was resumed. */
static JSValue t2_tls_problems(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_t *s = t2_tls_of(ctx, this_val);

    if (!s) {
        return JS_EXCEPTION;
    }

    JSValue list = JS_NewArray(ctx);

    JS_SetPropertyUint32(ctx, list, 0, JS_NewUint32(ctx, mbedtls_ssl_get_verify_result(&s->ssl)));

    for (uint32_t i = 0; i < s->depth; i++) {
        JSValue pair = JS_NewArray(ctx);

        JS_SetPropertyUint32(ctx, pair, 0, JS_NewUint32(ctx, s->flags[i]));
        JS_SetPropertyUint32(ctx, pair, 1, JS_NewBool(ctx, s->self_issued[i]));
        JS_SetPropertyUint32(ctx, list, i + 1, pair);
    }

    return list;
}

/* peerCertificates() -> what the peer sent, as DER, its own first */
static JSValue t2_tls_peer_certificates(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_t *s = t2_tls_of(ctx, this_val);

    if (!s) {
        return JS_EXCEPTION;
    }

    return t2_der_list(ctx, mbedtls_ssl_get_peer_cert(&s->ssl));
}

/* describe() -> { version, cipher, alpn, resumed } */
static JSValue t2_tls_describe(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_t *s = t2_tls_of(ctx, this_val);

    if (!s) {
        return JS_EXCEPTION;
    }

    JSValue result = JS_NewObject(ctx);
    const char *alpn = mbedtls_ssl_get_alpn_protocol(&s->ssl);
    bool over = mbedtls_ssl_is_handshake_over(&s->ssl);

    JS_SetPropertyStr(ctx, result, "version", JS_NewInt32(ctx, mbedtls_ssl_get_version_number(&s->ssl)));
    JS_SetPropertyStr(ctx, result, "cipher", JS_NewInt32(ctx, mbedtls_ssl_get_ciphersuite_id_from_ssl(&s->ssl)));
    JS_SetPropertyStr(ctx, result, "alpn", alpn ? JS_NewString(ctx, alpn) : JS_FALSE);
    JS_SetPropertyStr(ctx, result, "resumed", JS_NewBool(ctx, over && !s->full));

    return result;
}

/* alert() -> what the peer said was wrong, after FATAL_ALERT_MESSAGE, or -1 */
static JSValue t2_tls_alert(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    t2_tls_t *s = t2_tls_of(ctx, this_val);

    if (!s) {
        return JS_EXCEPTION;
    }

    const unsigned char *message = s->ssl.MBEDTLS_PRIVATE(in_msg);

    /* level, then description */
    return JS_NewInt32(ctx, s->failed && message && s->ssl.MBEDTLS_PRIVATE(in_msglen) >= 2 ? message[1] : -1);
}

/* sendAlert(description): ends the session, saying why. */
static JSValue t2_tls_send_alert(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    uint32_t description;

    if (JS_ToUint32(ctx, &description, argv[0])) {
        return JS_EXCEPTION;
    }

    t2_tls_t *s = t2_tls_of(ctx, this_val);

    if (!s) {
        return JS_EXCEPTION;
    }

    /* Also when it has failed already: mbedTLS does not always say why. Whatever
     * state it is in, this only writes one more record. */
    s->failed = true;
    mbedtls_ssl_send_alert_message(&s->ssl, MBEDTLS_SSL_ALERT_LEVEL_FATAL, (unsigned char) description);

    return JS_UNDEFINED;
}

/* exportKeyingMaterial(length, label, context | undefined) -> bytes, or
 * mbedTLS's error */
static JSValue t2_tls_export(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    uint32_t length;
    size_t label_length, context_length = 0;
    const uint8_t *context = NULL;
    T2_CSTRING_LEN(label, label_length, ctx, argv[1]);

    if (!label || JS_ToUint32(ctx, &length, argv[0])) {
        return JS_EXCEPTION;
    }

    if (length == 0 || length > 64 * 1024) {
        return JS_ThrowRangeError(ctx, "length is out of range");
    }

    if (!JS_IsUndefined(argv[2]) && !(context = JS_GetUint8Array(ctx, &context_length, argv[2]))) {
        return JS_EXCEPTION;
    }

    t2_tls_t *s = t2_tls_of(ctx, this_val);

    if (!s) {
        return JS_EXCEPTION;
    }

    uint8_t *bytes = malloc(length);

    if (!bytes) {
        return JS_ThrowOutOfMemory(ctx);
    }

    int r = mbedtls_ssl_export_keying_material(&s->ssl, bytes, length, label, label_length, context, context_length,
                                               context != NULL);
    JSValue result = r == 0 ? t2_new_bytes(ctx, bytes, length) : JS_NewInt32(ctx, r);

    mbedtls_platform_zeroize(bytes, length);
    free(bytes);

    return result;
}

/* --- the rest ---------------------------------------------------------------- */

/* ciphers() -> [[id, name], ...], in mbedTLS's order of preference */
static JSValue t2_tls_ciphers(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    const int *ids = mbedtls_ssl_list_ciphersuites();
    JSValue list = JS_NewArray(ctx);

    for (uint32_t i = 0; ids[i] != 0; i++) {
        JSValue pair = JS_NewArray(ctx);

        JS_SetPropertyUint32(ctx, pair, 0, JS_NewInt32(ctx, ids[i]));
        JS_SetPropertyUint32(ctx, pair, 1, JS_NewString(ctx, mbedtls_ssl_get_ciphersuite_name(ids[i])));
        JS_SetPropertyUint32(ctx, list, i, pair);
    }

    return list;
}

/* roots() -> the root certificates, as one PEM text */
static JSValue t2_tls_roots(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    return JS_NewStringLen(ctx, tjs_cacert_pem, tjs_cacert_pem_len);
}

/* digest(name, bytes) -> bytes, or null for a hash there is none of */
static JSValue t2_tls_digest(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    T2_CSTRING(name, ctx, argv[0]);
    uint8_t out[MBEDTLS_MD_MAX_SIZE];
    size_t length;

    if (!name) {
        return JS_EXCEPTION;
    }

    const uint8_t *bytes = JS_GetUint8Array(ctx, &length, argv[1]);

    if (!bytes) {
        return JS_EXCEPTION;
    }

    const mbedtls_md_info_t *md = mbedtls_md_info_from_string(name);

    if (!md || mbedtls_md(md, bytes, length, out)) {
        return JS_NULL;
    }

    return t2_new_bytes(ctx, out, mbedtls_md_get_size(md));
}

/* random(length) -> bytes fit for a key */
static JSValue t2_tls_random(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    uint8_t bytes[256];
    uint32_t length;

    if (JS_ToUint32(ctx, &length, argv[0])) {
        return JS_EXCEPTION;
    }

    if (length > sizeof(bytes)) {
        return JS_ThrowRangeError(ctx, "too many bytes");
    }

    if (t2_crypto_ready() != PSA_SUCCESS || psa_generate_random(bytes, length) != PSA_SUCCESS) {
        return JS_ThrowInternalError(ctx, "no source of random numbers");
    }

    return t2_new_bytes(ctx, bytes, length);
}

static const JSCFunctionListEntry t2_tls_ctx_proto[] = {
    JS_CFUNC_DEF("setCert", 1, t2_tls_ctx_set_cert),
    JS_CFUNC_DEF("setKey", 2, t2_tls_ctx_set_key),
    JS_CFUNC_DEF("addCA", 1, t2_tls_ctx_add_ca),
    JS_CFUNC_DEF("addCRL", 1, t2_tls_ctx_add_crl),
    JS_CFUNC_DEF("useRoots", 0, t2_tls_ctx_use_roots),
    JS_CFUNC_DEF("setTicketKeys", 2, t2_tls_ctx_set_ticket_keys),
    JS_CFUNC_DEF("certificates", 0, t2_tls_ctx_certificates),
    JS_CFUNC_DEF("issuers", 1, t2_tls_ctx_issuers),
};

static const JSCFunctionListEntry t2_tls_proto[] = {
    JS_CFUNC_DEF("feed", 1, t2_tls_feed),
    JS_CFUNC_DEF("take", 0, t2_tls_take),
    JS_CFUNC_DEF("handshake", 0, t2_tls_handshake),
    JS_CFUNC_DEF("read", 0, t2_tls_read),
    JS_CFUNC_DEF("write", 2, t2_tls_write),
    JS_CFUNC_DEF("closeNotify", 0, t2_tls_close_notify),
    JS_CFUNC_DEF("close", 0, t2_tls_free),
    JS_CFUNC_DEF("resume", 1, t2_tls_resume),
    JS_CFUNC_DEF("saveSession", 0, t2_tls_save_session),
    JS_CFUNC_DEF("issued", 0, t2_tls_issued),
    JS_CFUNC_DEF("problems", 0, t2_tls_problems),
    JS_CFUNC_DEF("peerCertificates", 0, t2_tls_peer_certificates),
    JS_CFUNC_DEF("describe", 0, t2_tls_describe),
    JS_CFUNC_DEF("alert", 0, t2_tls_alert),
    JS_CFUNC_DEF("sendAlert", 1, t2_tls_send_alert),
    JS_CFUNC_DEF("exportKeyingMaterial", 3, t2_tls_export),
};

static const JSCFunctionListEntry t2_tls_module[] = {
    JS_CFUNC_DEF("context", 0, t2_tls_new_ctx),
    JS_CFUNC_DEF("session", 4, t2_tls_new),
    JS_CFUNC_DEF("ciphers", 0, t2_tls_ciphers),
    JS_CFUNC_DEF("roots", 0, t2_tls_roots),
    JS_CFUNC_DEF("digest", 2, t2_tls_digest),
    JS_CFUNC_DEF("random", 1, t2_tls_random),
    JS_PROP_INT32_DEF("WANT", T2_TLS_WANT, 0),
    JS_PROP_INT32_DEF("DONE", T2_TLS_DONE, 0),
    JS_PROP_INT32_DEF("NEW_SESSION", T2_TLS_NEW_SESSION, 0),
};

static void t2_tls_define_class(JSContext *ctx, JSClassID *id, const JSClassDef *def,
                                const JSCFunctionListEntry *methods, int count) {
    JSRuntime *rt = JS_GetRuntime(ctx);
    JSValue proto = JS_NewObject(ctx);

    JS_NewClassID(rt, id);
    JS_NewClass(rt, *id, def);
    JS_SetPropertyFunctionList(ctx, proto, methods, count);
    JS_SetClassProto(ctx, *id, proto);
}

void t2_register_tls(JSContext *ctx, JSValue natives) {
    t2_tls_define_class(ctx, &t2_tls_ctx_class_id, &t2_tls_ctx_class, t2_tls_ctx_proto, T2_COUNTOF(t2_tls_ctx_proto));
    t2_tls_define_class(ctx, &t2_tls_class_id, &t2_tls_class, t2_tls_proto, T2_COUNTOF(t2_tls_proto));

    JSValue tls = JS_NewObjectProto(ctx, JS_NULL);

    JS_SetPropertyFunctionList(ctx, tls, t2_tls_module, T2_COUNTOF(t2_tls_module));
    JS_SetPropertyStr(ctx, natives, "tls", tls);
}
