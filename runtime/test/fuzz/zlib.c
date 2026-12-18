/*
 * The compression streams (runtime/src/zstream.c over miniz) against input
 * nobody would send, and against zlib itself.
 *
 * An input is ten hexadecimal digits, a newline, and some bytes:
 *
 *   0    even: the bytes are a compressed stream to read. odd: they are to be
 *        compressed and read back
 *   1    the kind of stream: raw, zlib, gzip, and to read, whichever it is
 *   2    the level
 *   3    the strategy
 *   4    the window
 *   5    how the input is cut up: 0 for not at all, otherwise into pieces of
 *        one of fifteen sizes
 *   6    how much room there is for output each time
 *   7    whether there is a dictionary, and how long; whether to refuse what
 *        follows the end of a stream
 *   8    compressing: which flush goes with each piece, and whether the level
 *        changes half way
 *   9    compressing: how many times over the bytes are given, and how each
 *        time differs from the last, so that there is more than a window of them
 *
 * Any character counts as a digit, by its low four bits, so that every mutation
 * of an input is an input.
 *
 * Besides what the sanitizers watch for, this checks three things itself.
 *
 * What zlib reads, this must read, to the same bytes, and the same wherever the
 * input was cut and however much room there was: the same verdict, the same
 * number of bytes left unread. TCP cuts where it likes, and a gzip file of
 * several members is only read right if each one stops exactly where it ends.
 *
 * What zlib refuses, this may read: miniz does not check everything zlib does
 * (runtime/docs/omissions.md). Then the only promises are the sanitizers', that
 * it ends, and that as far as two readings both got they got the same bytes.
 *
 * What is compressed must come back, read by this and read by zlib, at the
 * window it was written for and a few bytes at a time: that is how zlib is made
 * to notice a copy from further back than the window allows.
 *
 * And what zlib compresses, with the same settings, this must read.
 *
 * SPDX-License-Identifier: MIT
 */

#include "zstream.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* The real one. miniz has the same names, as macros, and is not included here. */
#include <zlib.h>

#define SETTINGS 11
#define MOST_OUTPUT ((size_t) 24 << 20)

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size);

const char *const t2_fuzz_words[] = {
    "\x1f\x8b\x08",       /* gzip */
    "\x1f\x8b\x08\x1e",   /* gzip, with an extra field, a name, a comment and a header CRC */
    "\x78\x9c",           /* zlib */
    "\x78\xbb",           /* zlib, with a dictionary */
    "\x18\x95",           /* zlib, a 512 byte window */
    "\x01\x05",           /* a last stored block, and the start of its length */
    "\xfa\xff",
    "\xff\xff",
    "\x03",               /* an empty last block of fixed codes */
    "\x05",               /* a last block of codes of its own */
    "\xed\xc1\x01\x0d",
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "the quick brown fox jumps over the lazy dog",
    NULL,
};

static const char sample_dictionary[] =
    "the quick brown fox jumps over the lazy dog while tessel boards blink their lights and compress every packet twice "
    "before sending it across the wire to nobody in particular, \x00\x01\x02\x03 and then some more of the same thing again";

static void broken(const char *what) {
    fprintf(stderr, "fuzz-zlib: %s\n", what);
    abort();
}

typedef struct {
    uint8_t *data;
    size_t size;
    size_t room;
} bytes_t;

static void put(bytes_t *b, const uint8_t *data, size_t size) {
    if (size > MOST_OUTPUT - b->size) {
        broken("more output than any input here can make");
    }

    if (b->size + size > b->room) {
        b->room = (b->size + size) * 2 + 4096;
        b->data = realloc(b->data, b->room);

        if (!b->data) {
            broken("no memory");
        }
    }

    if (size) {
        memcpy(b->data + b->size, data, size);
    }

    b->size += size;
}

/* For whoever is looking at a crash: FUZZ_VERBOSE=1 fuzz-zlib crash-... */
static void show(const char *whose, const bytes_t *b) {
    if (!getenv("FUZZ_VERBOSE")) {
        return;
    }

    fprintf(stderr, "%s: %zu bytes:", whose, b->size);

    for (size_t i = 0; i < b->size && i < 2000; i++) {
        fprintf(stderr, "%s%02x", i % 32 ? "" : "\n  ", b->data[i]);
    }

    fprintf(stderr, "\n");
}

static bool equal(const bytes_t *a, const uint8_t *data, size_t size) {
    return a->size == size && (size == 0 || memcmp(a->data, data, size) == 0);
}

/* Whether a and b are the same as far as the shorter goes. */
static bool agree(const bytes_t *a, const bytes_t *b) {
    size_t common = a->size < b->size ? a->size : b->size;

    return common == 0 || memcmp(a->data, b->data, common) == 0;
}

typedef struct {
    int code;
    const char *message; /* NULL unless it ended in an error */
    size_t unread;       /* what was left when the stream said it was over */
} verdict_t;

typedef struct {
    size_t piece;   /* 0: all at once */
    size_t room;
    int flush;      /* with each piece but the last */
    int new_level;  /* half way, unless it is -2 */
    int new_strategy;
} how_t;

/* Gives a stream its input as node:zlib would: each piece again and again
 * until there is room left over, then an empty one that asks it to finish. */
static verdict_t drive(t2_zstream_t *z, const uint8_t *in, size_t size, const how_t *how, bytes_t *out) {
    uint8_t chunk[4096];
    size_t at = 0;
    bool changed = how->new_level == -2;

    for (;;) {
        bool last = at == size;
        size_t piece = last ? 0 : (how->piece && how->piece < size - at ? how->piece : size - at);
        size_t left = piece;
        int code;

        if (!changed && at >= size / 2) {
            changed = true;

            if (t2_zstream_params(z, how->new_level, how->new_strategy, &code)) {
                /* It may refuse: there is something not yet flushed. Then
                 * nothing has changed. */
                if (code != T2_Z_STREAM_ERROR) {
                    broken("params() refused with a code that is not its own");
                }
            }
        }

        for (;;) {
            /* One byte of room at a time is a test for a while and then only
             * slow. */
            size_t room = out->size > 20000 ? sizeof(chunk) : how->room;
            size_t in_left = left;
            size_t out_left = room;
            const char *message = t2_zstream_run(z, last ? T2_Z_FINISH : how->flush, in + at + (piece - left), &in_left, chunk,
                                                 &out_left, &code);

            if (in_left > left || out_left > room) {
                broken("a call gave back more than it was given");
            }

            put(out, chunk, room - out_left);
            left = in_left;

            if (message) {
                return (verdict_t){ code, message, 0 };
            }

            if (out_left != 0) {
                break;
            }
        }

        /* Room to spare and input not taken: the stream is over, and what is
         * left is not part of it. */
        if (left) {
            return (verdict_t){ code, NULL, size - at - (piece - left) };
        }

        at += piece;

        if (last) {
            return (verdict_t){ code, NULL, 0 };
        }
    }
}

static unsigned digit(const uint8_t *data, int which) {
    return data[which] & 15;
}

typedef struct {
    int deflate_mode;
    int inflate_mode;
    int level;
    int strategy;
    int bits;
    const uint8_t *dictionary;
    size_t dictionary_length;
    bool reject;
} settings_t;

static t2_zstream_t *stream(const settings_t *s, bool deflating, int inflate_mode) {
    t2_zstream_t *z = t2_zstream_new(deflating ? s->deflate_mode : inflate_mode, s->bits, s->level, s->strategy, s->dictionary,
                                     s->dictionary_length, s->reject);

    if (!z) {
        broken("a stream that should have been made was not");
    }

    return z;
}

/* --- reading whatever it is ------------------------------------------------------ */

/* What zlib makes of the same bytes: whether it read a whole stream from them,
 * and what was in it. For gzip that is the first member. */
static bool zlib_reads_it(const settings_t *s, const uint8_t *data, size_t size, bytes_t *out) {
    static uint8_t chunk[65536];
    z_stream strm = { 0 };
    int bits = s->inflate_mode == T2_Z_INFLATERAW ? -s->bits
               : s->inflate_mode == T2_Z_GUNZIP   ? s->bits + 16
               : s->inflate_mode == T2_Z_UNZIP    ? s->bits + 32
                                                  : s->bits;
    int r;

    if (inflateInit2(&strm, bits) != Z_OK) {
        broken("zlib would not start");
    }

    if (s->dictionary && s->inflate_mode == T2_Z_INFLATERAW) {
        inflateSetDictionary(&strm, s->dictionary, (uInt) s->dictionary_length);
    }

    strm.next_in = (Bytef *) data;
    strm.avail_in = (uInt) size;

    do {
        strm.next_out = chunk;
        strm.avail_out = sizeof(chunk);
        r = inflate(&strm, Z_NO_FLUSH);

        if (r == Z_NEED_DICT && s->dictionary) {
            r = inflateSetDictionary(&strm, s->dictionary, (uInt) s->dictionary_length);
        }

        put(out, chunk, sizeof(chunk) - strm.avail_out);
    } while (r == Z_OK && (strm.avail_in || strm.avail_out == 0));

    inflateEnd(&strm);

    return r == Z_STREAM_END;
}

static void read_twice(const settings_t *s, const how_t *how, const uint8_t *data, size_t size) {
    static const how_t whole = { 0, 4096, T2_Z_NO_FLUSH, -2, 0 };
    bytes_t a = { 0 }, b = { 0 }, theirs = { 0 };
    t2_zstream_t *za = stream(s, false, s->inflate_mode);
    t2_zstream_t *zb = stream(s, false, s->inflate_mode);
    verdict_t va = drive(za, data, size, &whole, &a);
    verdict_t vb = drive(zb, data, size, how, &b);
    bool sound = zlib_reads_it(s, data, size, &theirs);

    /* A stream that ends in an error has given whatever it had got to in the
     * calls before the one that failed, which depends on the calls, and which
     * node:zlib throws away. What it gave must still be the same bytes. */
    if (va.message || vb.message ? !agree(&a, &b) : !equal(&a, b.data, b.size)) {
        show("whole", &a);
        show("in pieces", &b);
        broken("the same stream gave different bytes when it was cut up differently");
    }

    if (sound) {
        /* After a gzip member there may be another, or something that is not
         * one, and zlib stopped at the first. */
        bool more = s->inflate_mode == T2_Z_GUNZIP || s->inflate_mode == T2_Z_UNZIP;

        if (a.size < theirs.size || b.size < theirs.size || !agree(&a, &theirs) || !agree(&b, &theirs) ||
            (!more && (a.size != theirs.size || va.message || vb.message))) {
            show("zlib", &theirs);
            show("whole", &a);
            show("in pieces", &b);
            fprintf(stderr, "whole: %d %s; in pieces: %d %s\n", va.code, va.message ? va.message : "-", vb.code,
                    vb.message ? vb.message : "-");
            broken("zlib read this stream and this runtime did not, or read something else");
        }

        if (va.code != vb.code || (va.message == NULL) != (vb.message == NULL) ||
            (va.message && strcmp(va.message, vb.message) != 0)) {
            fprintf(stderr, "whole: %d %s; in pieces: %d %s\n", va.code, va.message ? va.message : "-", vb.code,
                    vb.message ? vb.message : "-");
            broken("the same stream got a different verdict when it was cut up differently");
        }

        if (va.unread != vb.unread) {
            fprintf(stderr, "whole: %zu unread; in pieces: %zu\n", va.unread, vb.unread);
            broken("the same stream ended in a different place when it was cut up differently");
        }
    }

    free(theirs.data);

    /* And once more after a reset, from the start: nothing of the first time
     * may be left in it. A gzip stream may refuse, part way through a member. */
    if (!va.message) {
        int code;

        if (!t2_zstream_reset(za, &code)) {
            bytes_t c = { 0 };
            verdict_t vc = drive(za, data, size, &whole, &c);

            if (!equal(&a, c.data, c.size) || vc.code != va.code || vc.unread != va.unread) {
                broken("a stream read differently after a reset");
            }

            free(c.data);
        }
    }

    t2_zstream_free(za);
    t2_zstream_free(zb);
    free(a.data);
    free(b.data);
}

/* --- compressing, and reading it back --------------------------------------------- */

/* zlib's number for a window and a kind of stream. */
static int zlib_bits(const settings_t *s) {
    return s->deflate_mode == T2_Z_DEFLATERAW ? -s->bits : s->deflate_mode == T2_Z_GZIP ? s->bits + 16 : s->bits;
}

/* zlib reads it, sixteen bytes at a time: with that little room a copy has to
 * come from its window, and one from too far back is refused. */
static void zlib_reads(const settings_t *s, const bytes_t *packed, const bytes_t *plain) {
    z_stream strm = { 0 };
    bytes_t out = { 0 };
    uint8_t chunk[16];
    int r;

    if (inflateInit2(&strm, zlib_bits(s)) != Z_OK) {
        broken("zlib would not start");
    }

    if (s->dictionary && s->deflate_mode == T2_Z_DEFLATERAW) {
        inflateSetDictionary(&strm, s->dictionary, (uInt) s->dictionary_length);
    }

    strm.next_in = packed->data;
    strm.avail_in = (uInt) packed->size;

    do {
        strm.next_out = chunk;
        strm.avail_out = sizeof(chunk);
        r = inflate(&strm, Z_NO_FLUSH);

        if (r == Z_NEED_DICT && s->dictionary) {
            r = inflateSetDictionary(&strm, s->dictionary, (uInt) s->dictionary_length);
        }

        put(&out, chunk, sizeof(chunk) - strm.avail_out);
    } while (r == Z_OK);

    if (r != Z_STREAM_END) {
        fprintf(stderr, "zlib: %d %s\n", r, strm.msg ? strm.msg : "-");
        broken("zlib could not read what was compressed");
    }

    if (strm.avail_in || !equal(&out, plain->data, plain->size)) {
        broken("zlib read something else from what was compressed");
    }

    inflateEnd(&strm);
    free(out.data);
}

static void zlib_writes(const settings_t *s, const bytes_t *plain, bytes_t *packed) {
    z_stream strm = { 0 };
    uint8_t chunk[4096];
    int r;

    if (deflateInit2(&strm, s->level, Z_DEFLATED, zlib_bits(s), 8, s->strategy) != Z_OK) {
        broken("zlib would not start compressing");
    }

    if (s->dictionary && s->deflate_mode != T2_Z_GZIP) {
        deflateSetDictionary(&strm, s->dictionary, (uInt) s->dictionary_length);
    }

    strm.next_in = plain->data;
    strm.avail_in = (uInt) plain->size;

    do {
        strm.next_out = chunk;
        strm.avail_out = sizeof(chunk);
        r = deflate(&strm, Z_FINISH);
        put(packed, chunk, sizeof(chunk) - strm.avail_out);
    } while (r == Z_OK || r == Z_BUF_ERROR);

    if (r != Z_STREAM_END) {
        broken("zlib could not compress");
    }

    deflateEnd(&strm);
}

/* This reads it, whole and then in pieces, and must get `plain` both times. */
static void reads(const settings_t *s, const how_t *how, const bytes_t *packed, const bytes_t *plain, int inflate_mode,
                  const char *whose) {
    static const how_t whole = { 0, 4096, T2_Z_NO_FLUSH, -2, 0 };
    const how_t pieces = { how->piece, how->room, T2_Z_NO_FLUSH, -2, 0 };

    for (int i = 0; i < 2; i++) {
        bytes_t out = { 0 };
        t2_zstream_t *z = stream(s, false, inflate_mode);
        verdict_t v = drive(z, packed->data, packed->size, i ? &pieces : &whole, &out);

        if (v.message || v.code != T2_Z_STREAM_END || v.unread || !equal(&out, plain->data, plain->size)) {
            fprintf(stderr, "%s, %s: %d %s, %zu unread, %zu bytes for %zu\n", whose, i ? "in pieces" : "whole", v.code,
                    v.message ? v.message : "-", v.unread, out.size, plain->size);
            broken("what was compressed did not come back");
        }

        t2_zstream_free(z);
        free(out.data);
    }
}

static void round_trip(const settings_t *s, const how_t *how, const uint8_t *data, size_t size, unsigned shape) {
    static const unsigned times[16] = { 1, 1, 1, 1, 1, 1, 2, 2, 3, 4, 5, 8, 9, 12, 16, 20 };
    bytes_t plain = { 0 }, packed = { 0 }, theirs = { 0 };

    /* Each time over, every byte is a little further on than the last time, so
     * that what repeats does so from further back than the bytes are long.
     * A window and a bit is as much as there is anything to learn from. */
    for (unsigned i = 0; i < times[shape] && (i == 0 || plain.size < 40000); i++) {
        size_t start = plain.size;

        put(&plain, data, size);

        for (size_t j = start; j < plain.size; j++) {
            plain.data[j] = (uint8_t) (plain.data[j] + i * (shape * 16));
        }
    }

    t2_zstream_t *z = stream(s, true, 0);
    verdict_t v = drive(z, plain.data, plain.size, how, &packed);

    if (v.message || v.code != T2_Z_STREAM_END || v.unread) {
        fprintf(stderr, "%d %s\n", v.code, v.message ? v.message : "-");
        broken("compressing did not end as it should");
    }

    t2_zstream_free(z);

    reads(s, how, &packed, &plain, s->inflate_mode, "this runtime's");
    zlib_reads(s, &packed, &plain);

    zlib_writes(s, &plain, &theirs);
    reads(s, how, &theirs, &plain, s->inflate_mode, "zlib's");

    free(plain.data);
    free(packed.data);
    free(theirs.data);
}

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size) {
    static const size_t rooms[16] = { 4096, 1, 2, 3, 7, 16, 64, 100, 257, 258, 259, 1000, 2048, 4095, 4096, 5 };
    static const size_t pieces[16] = { 0, 1, 2, 3, 5, 7, 16, 61, 100, 257, 1000, 4096, 4097, 9000, 32768, 33000 };
    static const int flushes[8] = { T2_Z_NO_FLUSH, T2_Z_NO_FLUSH, T2_Z_NO_FLUSH, T2_Z_PARTIAL_FLUSH,
                                    T2_Z_SYNC_FLUSH, T2_Z_FULL_FLUSH, T2_Z_BLOCK,  T2_Z_NO_FLUSH };

    if (size < SETTINGS) {
        return 0;
    }

    static const int deflates[4] = { T2_Z_DEFLATERAW, T2_Z_DEFLATE, T2_Z_GZIP, T2_Z_DEFLATE };
    static const int inflates[4] = { T2_Z_INFLATERAW, T2_Z_INFLATE, T2_Z_GUNZIP, T2_Z_UNZIP };

    bool compressing = digit(data, 0) & 1;
    unsigned kind = digit(data, 1) & 3;
    unsigned with = digit(data, 7);
    unsigned flushing = digit(data, 8);
    settings_t s = {
        .deflate_mode = deflates[kind],
        .inflate_mode = inflates[kind],
        .level = digit(data, 2) > 9 ? -1 : (int) digit(data, 2),
        .strategy = (int) (digit(data, 3) % 5),
        /* zlib has no window of 256 bytes, and what it does when asked for one
         * depends on the kind of stream. */
        .bits = (int) (9 + digit(data, 4) % 7),
        .reject = !compressing && (with & 8),
    };
    how_t how = {
        .piece = pieces[digit(data, 5)],
        .room = rooms[digit(data, 6)],
        .flush = flushes[flushing & 7],
        .new_level = flushing & 8 ? (int) (digit(data, 3) % 10) : -2,
        .new_strategy = (int) (digit(data, 2) % 5),
    };

    /* gzip has no dictionaries. */
    if ((with & 7) && s.deflate_mode != T2_Z_GZIP) {
        s.dictionary = (const uint8_t *) sample_dictionary;
        s.dictionary_length = (sizeof(sample_dictionary) - 1) * (with & 7) / 7;
    }

    /* A byte at a time is a test for a few thousand bytes and then only slow. */
    if (how.piece && how.piece < 16 && size > 3000) {
        how.piece *= 61;
    }

    if (compressing) {
        round_trip(&s, &how, data + SETTINGS, size - SETTINGS, digit(data, 9));
    } else {
        read_twice(&s, &how, data + SETTINGS, size - SETTINGS);
    }

    return 0;
}
