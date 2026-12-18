/*
 * Tessel 2 runtime — deflate, zlib and gzip streams, behind node:zlib.
 *
 * miniz turns bytes into raw deflate and back (tdefl, tinfl). Everything around
 * that is here: the zlib and gzip wrappers and their checksums, what each kind
 * of flush means, preset dictionaries, windows smaller than 32 KB, and gzip
 * files of more than one member. miniz has a zlib-shaped API of its own that
 * does none of those, so it is not used.
 *
 * run() answers as zlib's deflate() and inflate() do as far as Node can tell:
 * it takes input and gives output until one runs out, and says Z_STREAM_END
 * when the stream is over. The policy Node keeps in node_zlib.cc is here too:
 * which codes are errors, and what a gzip file does after its first member.
 *
 * Nothing here knows about JS. run() touches only what it is given, so it can
 * be run on a threadpool thread, and fuzzed without an engine
 * (runtime/test/fuzz/zlib.c).
 *
 * SPDX-License-Identifier: MIT
 */

#include "zstream.h"

#include <miniz.h>
#include <stdlib.h>
#include <string.h>

#define ZS_WINDOW TINFL_LZ_DICT_SIZE /* 32 KB: the furthest back deflate can point */

typedef struct {
    const uint8_t *at;
    size_t left;
} zs_in_t;

typedef struct {
    uint8_t *at;
    size_t left;
} zs_out_t;

/* Where a stream being decompressed has got to. */
enum {
    ZS_DETECT, /* T2_Z_UNZIP, before its first two bytes say which it is */
    ZS_ZLIB_HEAD,
    ZS_GZIP_HEAD,
    ZS_BODY,
    ZS_TAIL,
    ZS_END
};

/* Where in a gzip header, in the order the fields come. */
enum {
    GZ_ID1,
    GZ_ID2,
    GZ_METHOD,
    GZ_FLAGS,
    GZ_FIXED, /* the time, the extra flags and the system: six bytes nobody reads */
    GZ_EXTRA_LENGTH1,
    GZ_EXTRA_LENGTH2,
    GZ_EXTRA,
    GZ_NAME,
    GZ_COMMENT,
    GZ_HEAD_CRC1,
    GZ_HEAD_CRC2,
    GZ_DONE
};

enum {
    GZ_HAS_HEAD_CRC = 2,
    GZ_HAS_EXTRA = 4,
    GZ_HAS_NAME = 8,
    GZ_HAS_COMMENT = 16,
    GZ_RESERVED = 0xe0
};

typedef struct {
    tinfl_decompressor decomp;
    size_t at;   /* where in the window the next byte goes, and the next to hand over is */
    size_t have; /* how many are there to hand over */
    /* What tinfl writes into and copies matches out of. It does not check that
     * a match starts inside the stream, so this begins as zeroes: a stream that
     * points back past its own start gets those, not what was in the heap. */
    uint8_t window[ZS_WINDOW];
} zs_inflater_t;

typedef struct {
    tdefl_compressor comp;
} zs_deflater_t;

struct t2_zstream {
    int mode;
    int kind; /* the mode, or what a T2_Z_UNZIP turned out to be */
    bool deflating;
    int window_bits;
    int level;
    int strategy;
    bool reject_garbage;

    uint8_t *dictionary; /* the last 32 KB of it, which is all that can be pointed at */
    size_t dictionary_length;
    uint32_t dictionary_id; /* the Adler-32 of all of it */

    bool failed;
    const char *message;

    bool started;
    bool body_done; /* the deflate stream inside is over */
    int stage;      /* decompressing */
    int step;       /* where in a header */
    uint32_t check; /* Adler-32 or CRC-32 of the uncompressed bytes so far */
    uint32_t total; /* how many of them, as gzip counts: modulo 4 GB */

    uint8_t head[10];
    unsigned head_length;
    unsigned head_at;
    uint8_t tail[8];
    unsigned tail_length;
    unsigned tail_at;

    /* A gzip header on its way in. */
    uint8_t gz_flags;
    uint32_t gz_count;
    uint32_t gz_crc;

    /* Compressing. */
    bool ended;
    int want;      /* a sync or full flush that has begun and not yet all been written */
    int clean;     /* the last flush that finished, if nothing has gone in since */
    bool settled;  /* the compressor has nothing waiting that there was no room for */
    bool fed;      /* something has gone in since it was last started */
    size_t window; /* how far back a match may point */
    size_t since;  /* how much has gone in since it last forgot everything */

    /* What Node keeps so as to refuse reset() in the middle of a gzip member. */
    bool complete;
    bool emitted;

    zs_inflater_t *inflater;
    zs_deflater_t *deflater;
};

static int zs_fail(t2_zstream_t *z, int code, const char *message) {
    z->message = message;

    return code;
}

/* --- decompressing ------------------------------------------------------------- */

static void zs_load_dictionary(t2_zstream_t *z) {
    /* At the end of the window, which is where the bytes before the first one
     * are looked for. */
    memcpy(z->inflater->window + ZS_WINDOW - z->dictionary_length, z->dictionary, z->dictionary_length);
}

static void zs_begin_body(t2_zstream_t *z) {
    zs_inflater_t *s = z->inflater;

    tinfl_init(&s->decomp);
    s->at = 0;
    s->have = 0;
    z->body_done = false;
    z->check = z->kind == T2_Z_INFLATE ? MZ_ADLER32_INIT : MZ_CRC32_INIT;
    z->total = 0;
    z->stage = ZS_BODY;

    if (z->kind == T2_Z_INFLATERAW && z->dictionary) {
        zs_load_dictionary(z);
    }
}

/* The start of a stream, or of the next member of a gzip file. */
static void zs_begin_inflate(t2_zstream_t *z, int kind) {
    memset(z->inflater->window, 0, ZS_WINDOW);
    z->kind = kind;
    z->head_length = 0;
    z->step = GZ_ID1;
    z->gz_crc = MZ_CRC32_INIT;
    z->tail_length = 0;

    switch (kind) {
    case T2_Z_UNZIP:
        z->stage = ZS_DETECT;
        break;
    case T2_Z_GUNZIP:
        z->stage = ZS_GZIP_HEAD;
        break;
    case T2_Z_INFLATE:
        z->stage = ZS_ZLIB_HEAD;
        break;
    default:
        zs_begin_body(z);
    }
}

/* Each of these takes a stage as far as it can. 1: it is done, go on to the
 * next. 0: it needs more input, or more room. Less: an error. */

/* Node's rule, not zlib's: gzip if the first two bytes are gzip's, and zlib
 * otherwise, with whatever was read counting as the start of its header. */
static int zs_detect(t2_zstream_t *z, zs_in_t *in) {
    if (z->head_length == 0) {
        if (!in->left) {
            return 0;
        }

        if (in->at[0] != 0x1f) {
            z->kind = T2_Z_INFLATE;
            z->stage = ZS_ZLIB_HEAD;

            return 1;
        }

        z->head[z->head_length++] = *in->at++;
        in->left--;
    }

    if (!in->left) {
        return 0;
    }

    if (in->at[0] != 0x8b) {
        z->kind = T2_Z_INFLATE;
        z->stage = ZS_ZLIB_HEAD;

        return 1;
    }

    z->head[z->head_length++] = *in->at++;
    in->left--;
    z->gz_crc = (uint32_t) mz_crc32(MZ_CRC32_INIT, z->head, 2);
    z->kind = T2_Z_GUNZIP;
    z->stage = ZS_GZIP_HEAD;
    z->step = GZ_METHOD;

    return 1;
}

/* Whether the first `length` bytes of the header are in hand, after taking what
 * it can of them. It is asked about the same header more than once, for more
 * each time. */
static bool zs_fill_head(t2_zstream_t *z, zs_in_t *in, unsigned length) {
    while (z->head_length < length && in->left) {
        z->head[z->head_length++] = *in->at++;
        in->left--;
    }

    return z->head_length >= length;
}

static int zs_zlib_head(t2_zstream_t *z, zs_in_t *in) {
    if (!zs_fill_head(z, in, 2)) {
        return 0;
    }

    unsigned method = z->head[0];
    unsigned flags = z->head[1];

    /* Checked each time round, which for a stream with a dictionary is twice.
     * The messages, and the order they are tried in, are zlib's. */
    if (((method << 8) | flags) % 31 != 0) {
        return zs_fail(z, T2_Z_DATA_ERROR, "incorrect header check");
    }

    if ((method & 15) != 8) {
        return zs_fail(z, T2_Z_DATA_ERROR, "unknown compression method");
    }

    unsigned bits = (method >> 4) + 8;

    if (bits > T2_Z_MAX_WINDOW_BITS || (z->window_bits && bits > (unsigned) z->window_bits)) {
        return zs_fail(z, T2_Z_DATA_ERROR, "invalid window size");
    }

    if (!(flags & 0x20)) {
        zs_begin_body(z);

        return 1;
    }

    /* Compressed against a dictionary, named by its checksum. */
    if (!zs_fill_head(z, in, 6)) {
        return 0;
    }

    uint32_t id = ((uint32_t) z->head[2] << 24) | ((uint32_t) z->head[3] << 16) | ((uint32_t) z->head[4] << 8) | z->head[5];

    if (!z->dictionary || id != z->dictionary_id) {
        return T2_Z_NEED_DICT;
    }

    zs_begin_body(z);
    zs_load_dictionary(z);

    return 1;
}

/* What comes after a part of the gzip header, given which optional ones the
 * flags say are there. */
static void zs_gzip_after(t2_zstream_t *z, int done) {
    if (done < GZ_EXTRA && (z->gz_flags & GZ_HAS_EXTRA)) {
        z->step = GZ_EXTRA_LENGTH1;
    } else if (done < GZ_NAME && (z->gz_flags & GZ_HAS_NAME)) {
        z->step = GZ_NAME;
    } else if (done < GZ_COMMENT && (z->gz_flags & GZ_HAS_COMMENT)) {
        z->step = GZ_COMMENT;
    } else if (done < GZ_HEAD_CRC2 && (z->gz_flags & GZ_HAS_HEAD_CRC)) {
        z->step = GZ_HEAD_CRC1;
    } else {
        z->step = GZ_DONE;
    }
}

/* A byte at a time: a header is ten bytes unless someone has put a file name in
 * it, and any of its fields can be cut in two by where the input was. */
static int zs_gzip_head(t2_zstream_t *z, zs_in_t *in) {
    while (z->step != GZ_DONE) {
        if (!in->left) {
            return 0;
        }

        uint8_t byte = *in->at++;

        in->left--;

        if (z->step < GZ_HEAD_CRC1) {
            z->gz_crc = (uint32_t) mz_crc32(z->gz_crc, &byte, 1);
        }

        switch (z->step) {
        case GZ_ID1:
            if (byte != 0x1f) {
                return zs_fail(z, T2_Z_DATA_ERROR, "incorrect header check");
            }

            z->step = GZ_ID2;
            break;
        case GZ_ID2:
            if (byte != 0x8b) {
                return zs_fail(z, T2_Z_DATA_ERROR, "incorrect header check");
            }

            z->step = GZ_METHOD;
            break;
        case GZ_METHOD:
            if (byte != 8) {
                return zs_fail(z, T2_Z_DATA_ERROR, "unknown compression method");
            }

            z->step = GZ_FLAGS;
            break;
        case GZ_FLAGS:
            if (byte & GZ_RESERVED) {
                return zs_fail(z, T2_Z_DATA_ERROR, "unknown header flags set");
            }

            z->gz_flags = byte;
            z->gz_count = 6;
            z->step = GZ_FIXED;
            break;
        case GZ_FIXED:
            if (--z->gz_count == 0) {
                zs_gzip_after(z, GZ_FIXED);
            }

            break;
        case GZ_EXTRA_LENGTH1:
            z->gz_count = byte;
            z->step = GZ_EXTRA_LENGTH2;
            break;
        case GZ_EXTRA_LENGTH2:
            z->gz_count |= (uint32_t) byte << 8;

            if (z->gz_count) {
                z->step = GZ_EXTRA;
            } else {
                zs_gzip_after(z, GZ_EXTRA);
            }

            break;
        case GZ_EXTRA:
            if (--z->gz_count == 0) {
                zs_gzip_after(z, GZ_EXTRA);
            }

            break;
        case GZ_NAME:
        case GZ_COMMENT:
            if (byte == 0) {
                zs_gzip_after(z, z->step);
            }

            break;
        case GZ_HEAD_CRC1:
            z->gz_count = byte;
            z->step = GZ_HEAD_CRC2;
            break;
        default: /* GZ_HEAD_CRC2 */
            if ((z->gz_count | ((uint32_t) byte << 8)) != (z->gz_crc & 0xffff)) {
                return zs_fail(z, T2_Z_DATA_ERROR, "header crc mismatch");
            }

            z->step = GZ_DONE;
        }
    }

    zs_begin_body(z);

    return 1;
}

static int zs_body(t2_zstream_t *z, zs_in_t *in, zs_out_t *out) {
    zs_inflater_t *s = z->inflater;

    for (;;) {
        /* Hand over what has been decompressed before decompressing more: it is
         * in the way. */
        if (s->have) {
            size_t n = s->have < out->left ? s->have : out->left;

            memcpy(out->at, s->window + s->at, n);

            if (z->kind == T2_Z_INFLATE) {
                z->check = (uint32_t) mz_adler32(z->check, out->at, n);
            } else if (z->kind == T2_Z_GUNZIP) {
                z->check = (uint32_t) mz_crc32(z->check, out->at, n);
            }

            z->total += (uint32_t) n;
            out->at += n;
            out->left -= n;
            s->at = (s->at + n) & (ZS_WINDOW - 1);
            s->have -= n;

            if (s->have) {
                return 0;
            }
        }

        if (z->body_done) {
            z->stage = ZS_TAIL;

            return 1;
        }

        /* Up to the end of the window, and round again for the rest. */
        size_t taken = in->left;
        size_t made = ZS_WINDOW - s->at;
        tinfl_status status =
            tinfl_decompress(&s->decomp, in->at, &taken, s->window, s->window + s->at, &made, TINFL_FLAG_HAS_MORE_INPUT);

        in->at += taken;
        in->left -= taken;
        s->have = made;

        /* tinfl says only that it failed. zlib would say how. The second is a
         * tinfl that wants room and has all of the window to write in: it would
         * be asked again for ever. */
        if (status < TINFL_STATUS_DONE || (status == TINFL_STATUS_HAS_MORE_OUTPUT && !made && !taken)) {
            return zs_fail(z, T2_Z_DATA_ERROR, "invalid compressed data");
        }

        /* More bytes than the input could have asked for. A block brings its
         * own codes, and may bring one, or none. zlib refuses a block that then
         * uses a code it did not bring. tinfl reads that as a zero byte which
         * took no bits to say, and the next is the same, so it writes zeros for
         * as long as it is given room, from input it has stopped reading: five
         * bytes that decompress to everything.
         *
         * Deflate's best is 258 bytes for two bits, and what tinfl holds over
         * from the call before is under eight bytes and one copy. Past 24 bytes
         * taken, a window is within that whatever was in them. */
        if (taken < 24 && made > (taken + 8) * 1032 + 258) {
            return zs_fail(z, T2_Z_DATA_ERROR, "invalid compressed data");
        }

        if (status == TINFL_STATUS_DONE) {
            /* The same code that was not brought has another effect. tinfl
             * reads ahead, and at the end gives back what it did not need, but
             * only from the input of the call it is in. Looking for a code that
             * takes no bits it reads more than there is any need for, and what
             * it read in an earlier call it keeps: the bytes after the stream,
             * which are the checksum, or the next gzip member. It asserts that
             * this cannot happen. It leaves the count where it can be seen. */
            if (s->decomp.m_num_bits != 0) {
                return zs_fail(z, T2_Z_DATA_ERROR, "invalid compressed data");
            }

            z->body_done = true;
        } else if (status == TINFL_STATUS_NEEDS_MORE_INPUT && !made) {
            return 0;
        }
    }
}

static uint32_t zs_le32(const uint8_t *bytes) {
    return bytes[0] | ((uint32_t) bytes[1] << 8) | ((uint32_t) bytes[2] << 16) | ((uint32_t) bytes[3] << 24);
}

static int zs_tail(t2_zstream_t *z, zs_in_t *in) {
    unsigned length = z->kind == T2_Z_INFLATE ? 4 : z->kind == T2_Z_GUNZIP ? 8 : 0;

    while (z->tail_length < length) {
        if (!in->left) {
            return 0;
        }

        z->tail[z->tail_length++] = *in->at++;
        in->left--;
    }

    if (z->kind == T2_Z_INFLATE) {
        uint32_t sum = ((uint32_t) z->tail[0] << 24) | ((uint32_t) z->tail[1] << 16) | ((uint32_t) z->tail[2] << 8) | z->tail[3];

        if (sum != z->check) {
            return zs_fail(z, T2_Z_DATA_ERROR, "incorrect data check");
        }
    } else if (z->kind == T2_Z_GUNZIP) {
        if (zs_le32(z->tail) != z->check) {
            return zs_fail(z, T2_Z_DATA_ERROR, "incorrect data check");
        }

        if (zs_le32(z->tail + 4) != z->total) {
            return zs_fail(z, T2_Z_DATA_ERROR, "incorrect length check");
        }
    }

    z->stage = ZS_END;

    return 1;
}

static int zs_inflate(t2_zstream_t *z, zs_in_t *in, zs_out_t *out) {
    for (;;) {
        int r;

        switch (z->stage) {
        case ZS_DETECT:
            r = zs_detect(z, in);
            break;
        case ZS_ZLIB_HEAD:
            r = zs_zlib_head(z, in);
            break;
        case ZS_GZIP_HEAD:
            r = zs_gzip_head(z, in);
            break;
        case ZS_BODY:
            r = zs_body(z, in, out);
            break;
        case ZS_TAIL:
            r = zs_tail(z, in);
            break;
        default: /* ZS_END */
            /* A gzip file may be several, one after another. Node goes on to
             * the next unless what follows starts with a zero, which it takes
             * for padding and leaves unread. Anything else that is not a gzip
             * header is an error, as it is in Node. */
            if (z->kind != T2_Z_GUNZIP || z->reject_garbage || !in->left || in->at[0] == 0) {
                return T2_Z_STREAM_END;
            }

            zs_begin_inflate(z, T2_Z_GUNZIP);
            r = 1;
        }

        if (r < 0 || r == T2_Z_NEED_DICT) {
            return r;
        }

        if (r == 0) {
            return T2_Z_OK;
        }
    }
}

/* --- compressing ----------------------------------------------------------------- */

enum {
    ZS_MORE_ROOM, /* the output is full, and there may be more to come */
    ZS_DONE,      /* everything given went in, and what was asked for is written */
    ZS_BROKEN
};

static int zs_level(const t2_zstream_t *z) {
    return z->level < 0 ? MZ_DEFAULT_LEVEL : z->level;
}

static int zs_flags(const t2_zstream_t *z) {
    /* A window of zero or less means no zlib header from miniz: ours is written
     * here. */
    return (int) tdefl_create_comp_flags_from_zip_params(zs_level(z), -MZ_DEFAULT_WINDOW_BITS, z->strategy);
}

/* One call to the compressor, and the two cursors moved past what it used. */
static tdefl_status zs_compress(t2_zstream_t *z, zs_in_t *in, size_t *length, zs_out_t *out, tdefl_flush flush) {
    size_t taken = *length;
    size_t made = out->left;
    tdefl_status status = tdefl_compress(&z->deflater->comp, in->at, &taken, out->at, &made, flush);

    /* It keeps what it has no room to write, and a call that begins with some
     * of that kept does nothing but write it. Having had room to spare is how
     * to know it is keeping nothing. */
    z->settled = made < out->left;

    if (taken) {
        if (z->kind == T2_Z_DEFLATE) {
            z->check = (uint32_t) mz_adler32(z->check, in->at, taken);
        } else if (z->kind == T2_Z_GZIP) {
            z->check = (uint32_t) mz_crc32(z->check, in->at, taken);
        }

        z->total += (uint32_t) taken;
        z->since += taken;
        z->fed = true;
        z->clean = T2_Z_NO_FLUSH;
    }

    in->at += taken;
    in->left -= taken;
    *length -= taken;
    out->at += made;
    out->left -= made;

    return status;
}

/* Puts `length` bytes of the input through the compressor and has it do what
 * `flush` says with them. */
static int zs_pump(t2_zstream_t *z, zs_in_t *in, size_t length, zs_out_t *out, tdefl_flush flush) {
    /* Each call either takes input, writes output or finishes, so this ends.
     * The count is for a miniz that does none of them. */
    for (int idle = 0; idle < 4;) {
        bool settled = z->settled;
        size_t had = length;
        size_t room = out->left;
        tdefl_status status = zs_compress(z, in, &length, out, flush);

        if (status < TDEFL_STATUS_OKAY) {
            return ZS_BROKEN;
        }

        if (status == TDEFL_STATUS_DONE) {
            return ZS_DONE;
        }

        if (flush == TDEFL_NO_FLUSH && !length) {
            return ZS_DONE;
        }

        if (!out->left) {
            return ZS_MORE_ROOM;
        }

        /* There was room to spare. If the compressor began with nothing kept
         * and took everything, then it also flushed: it does that last, in the
         * same call. If it began with something kept, all it did was write
         * that, and the flush is still to do. Which is not always true: the
         * flush may be what it had kept. Then it flushes twice, which costs a
         * few bytes and is still a valid stream. miniz does not say which, and
         * guessing wrong the other way would hold bytes back. */
        if (flush != TDEFL_FINISH && settled && !length) {
            return ZS_DONE;
        }

        idle = had == length && room == out->left ? idle + 1 : 0;
    }

    return ZS_BROKEN;
}

static tdefl_flush zs_flush_of(int flush) {
    switch (flush) {
    case T2_Z_NO_FLUSH:
        return TDEFL_NO_FLUSH;
    case T2_Z_FULL_FLUSH:
        return TDEFL_FULL_FLUSH;
    case T2_Z_FINISH:
        return TDEFL_FINISH;
    default:
        /* A partial flush and Z_BLOCK promise less than a sync flush does, and
         * miniz has neither. */
        return TDEFL_SYNC_FLUSH;
    }
}

/* A new compressor, with the dictionary behind it if there is one. */
static bool zs_begin_deflate(t2_zstream_t *z) {
    tdefl_compressor *comp = &z->deflater->comp;

    tdefl_init(comp, NULL, NULL, zs_flags(z));
    z->settled = true;
    z->fed = false;
    z->want = T2_Z_NO_FLUSH;
    z->clean = T2_Z_NO_FLUSH;
    z->since = 0;

    if (!z->dictionary || z->kind == T2_Z_GZIP) {
        return true;
    }

    /* miniz cannot be given a dictionary, but it can be given data. Compress
     * the dictionary, flush so that what comes next starts on a byte, and throw
     * the output away: the compressor now remembers it, and what it writes from
     * here is what a stream with that dictionary preset looks like. */
    const uint8_t *at = z->dictionary;
    size_t left = z->dictionary_length;

    /* With a small window only so much of it can be pointed at, and what is
     * kept of it uses up the window. Half each. */
    if (left > z->window / 2 && z->window < ZS_WINDOW) {
        at += left - z->window / 2;
        left = z->window / 2;
    }

    z->since = left;

    for (bool settled = true;;) {
        uint8_t discard[512];
        size_t taken = left;
        size_t made = sizeof(discard);

        if (tdefl_compress(comp, at, &taken, discard, &made, TDEFL_SYNC_FLUSH) != TDEFL_STATUS_OKAY) {
            return false;
        }

        at += taken;
        left -= taken;

        /* As in zs_pump: done when a call that began with nothing kept took
         * the rest and had room left over. */
        if (settled && !left && made < sizeof(discard)) {
            return true;
        }

        settled = made < sizeof(discard);
    }
}

static void zs_put_be32(uint8_t *bytes, uint32_t value) {
    bytes[0] = (uint8_t) (value >> 24);
    bytes[1] = (uint8_t) (value >> 16);
    bytes[2] = (uint8_t) (value >> 8);
    bytes[3] = (uint8_t) value;
}

static void zs_put_le32(uint8_t *bytes, uint32_t value) {
    bytes[0] = (uint8_t) value;
    bytes[1] = (uint8_t) (value >> 8);
    bytes[2] = (uint8_t) (value >> 16);
    bytes[3] = (uint8_t) (value >> 24);
}

/* The bytes before the compressed data, which are zlib's to the bit: tools
 * compare them. */
static void zs_deflate_head(t2_zstream_t *z) {
    int level = zs_level(z);
    bool fastest = z->strategy >= MZ_HUFFMAN_ONLY || level < 2;

    z->head_at = 0;
    z->head_length = 0;
    z->tail_at = 0;
    z->tail_length = 0;
    z->total = 0;

    if (z->kind == T2_Z_GZIP) {
        static const uint8_t gzip[10] = { 0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3 /* Unix */ };

        memcpy(z->head, gzip, sizeof(gzip));
        z->head[8] = level == 9 ? 2 : fastest ? 4 : 0;
        z->head_length = sizeof(gzip);
        z->check = MZ_CRC32_INIT;
    } else if (z->kind == T2_Z_DEFLATE) {
        unsigned bits = z->window_bits < 9 ? 9 : (unsigned) z->window_bits;
        unsigned head = (8 | ((bits - 8) << 4)) << 8;

        head |= (fastest ? 0u : level < 6 ? 1u : level == 6 ? 2u : 3u) << 6;

        if (z->dictionary) {
            head |= 0x20;
        }

        head += 31 - head % 31;
        z->head[0] = (uint8_t) (head >> 8);
        z->head[1] = (uint8_t) head;
        z->head_length = 2;

        if (z->dictionary) {
            zs_put_be32(z->head + 2, z->dictionary_id);
            z->head_length = 6;
        }

        z->check = MZ_ADLER32_INIT;
    }
}

static void zs_deflate_tail(t2_zstream_t *z) {
    if (z->kind == T2_Z_GZIP) {
        zs_put_le32(z->tail, z->check);
        zs_put_le32(z->tail + 4, z->total);
        z->tail_length = 8;
    } else if (z->kind == T2_Z_DEFLATE) {
        zs_put_be32(z->tail, z->check);
        z->tail_length = 4;
    }
}

/* True when all of it has been written. */
static bool zs_put(const uint8_t *bytes, unsigned length, unsigned *at, zs_out_t *out) {
    size_t n = length - *at < out->left ? length - *at : out->left;

    memcpy(out->at, bytes + *at, n);
    out->at += n;
    out->left -= n;
    *at += (unsigned) n;

    return *at == length;
}

static int zs_deflate(t2_zstream_t *z, int flush, zs_in_t *in, zs_out_t *out) {
    tdefl_flush asked = zs_flush_of(flush);

    if (z->ended) {
        /* zlib says the stream has ended as often as it is asked to finish it. */
        return asked == TDEFL_FINISH ? T2_Z_STREAM_END : zs_fail(z, T2_Z_STREAM_ERROR, "stream error");
    }

    if (!z->started) {
        if (!zs_begin_deflate(z)) {
            return zs_fail(z, T2_Z_STREAM_ERROR, "Failed to set dictionary");
        }

        zs_deflate_head(z);
        z->body_done = false;
        z->started = true;
    }

    if (!zs_put(z->head, z->head_length, &z->head_at, out)) {
        return T2_Z_OK;
    }

    while (!z->body_done) {
        size_t length = in->left;
        bool last = true;
        bool forget = false;

        /* A window smaller than miniz's. It cannot be told to look back less
         * far, but it can be told to forget everything, and after that it can
         * only point at what has gone in since. So that is never allowed to be
         * more than a window's worth. It compresses worse than zlib would, and
         * what it writes is something a small window can read. */
        if (z->window < ZS_WINDOW) {
            size_t room = z->window - z->since;

            if (length > room) {
                length = room;
                last = false;
            }

            forget = length == room;
        }

        tdefl_flush doing = last ? asked : TDEFL_FULL_FLUSH;

        if (doing != TDEFL_FINISH) {
            if (forget) {
                doing = TDEFL_FULL_FLUSH;
            }

            /* One that had begun is finished whatever is asked for now. */
            if ((int) doing < z->want) {
                doing = (tdefl_flush) z->want;
            }

            /* Asked again for a flush that is done, with nothing new to flush:
             * Node does this whenever the output filled up, and zlib does
             * nothing. So nothing. */
            if (doing != TDEFL_NO_FLUSH && !length && !z->want && z->settled && z->clean >= (int) doing) {
                break;
            }
        }

        int r = zs_pump(z, in, length, out, doing);

        if (r == ZS_BROKEN) {
            return zs_fail(z, T2_Z_STREAM_ERROR, "stream error");
        }

        if (r == ZS_MORE_ROOM) {
            if (doing == TDEFL_SYNC_FLUSH || doing == TDEFL_FULL_FLUSH) {
                z->want = doing;
            }

            return T2_Z_OK;
        }

        if (doing == TDEFL_FINISH) {
            z->body_done = true;
            zs_deflate_tail(z);
        } else if (doing != TDEFL_NO_FLUSH) {
            z->want = T2_Z_NO_FLUSH;
            z->clean = doing;

            if (doing == TDEFL_FULL_FLUSH) {
                z->since = 0;
            }
        }

        if (!in->left) {
            break;
        }
    }

    if (!z->body_done) {
        return T2_Z_OK;
    }

    if (!zs_put(z->tail, z->tail_length, &z->tail_at, out)) {
        return T2_Z_OK;
    }

    z->ended = true;

    return T2_Z_STREAM_END;
}

/* --- what the rest of the runtime calls ------------------------------------------- */

t2_zstream_t *t2_zstream_new(int mode, int window_bits, int level, int strategy, const uint8_t *dictionary,
                             size_t dictionary_length, bool reject_garbage) {
    bool deflating = mode == T2_Z_DEFLATE || mode == T2_Z_GZIP || mode == T2_Z_DEFLATERAW;
    bool any_window = window_bits == 0 && (mode == T2_Z_INFLATE || mode == T2_Z_GUNZIP || mode == T2_Z_UNZIP);

    if (mode < T2_Z_DEFLATE || mode > T2_Z_UNZIP || level < -1 || level > T2_Z_MAX_LEVEL || strategy < 0 ||
        strategy > T2_Z_MAX_STRATEGY || (!any_window && (window_bits < T2_Z_MIN_WINDOW_BITS || window_bits > T2_Z_MAX_WINDOW_BITS))) {
        return NULL;
    }

    t2_zstream_t *z = calloc(1, sizeof(*z));

    if (!z) {
        return NULL;
    }

    z->mode = mode;
    z->kind = mode;
    z->deflating = deflating;
    z->window_bits = window_bits;
    z->level = level;
    z->strategy = strategy;
    z->reject_garbage = reject_garbage;
    z->complete = true;
    /* zlib's smallest window is 512 bytes whatever it is asked for. */
    z->window = (size_t) 1 << (window_bits < 9 ? 9 : window_bits);

    if (dictionary && dictionary_length) {
        size_t kept = dictionary_length < ZS_WINDOW ? dictionary_length : ZS_WINDOW;

        z->dictionary = malloc(kept);

        if (!z->dictionary) {
            free(z);

            return NULL;
        }

        memcpy(z->dictionary, dictionary + dictionary_length - kept, kept);
        z->dictionary_length = kept;
        z->dictionary_id = (uint32_t) mz_adler32(MZ_ADLER32_INIT, dictionary, dictionary_length);
    }

    return z;
}

void t2_zstream_free(t2_zstream_t *z) {
    if (!z) {
        return;
    }

    free(z->dictionary);
    free(z->inflater);
    free(z->deflater);
    free(z);
}

bool t2_zstream_prepare(t2_zstream_t *z) {
    if (z->deflating) {
        if (!z->deflater) {
            z->deflater = calloc(1, sizeof(*z->deflater));
        }

        return z->deflater != NULL;
    }

    if (!z->inflater) {
        z->inflater = calloc(1, sizeof(*z->inflater));
    }

    return z->inflater != NULL;
}

const char *t2_zstream_run(t2_zstream_t *z, int flush, const uint8_t *in_bytes, size_t *in_length, uint8_t *out_bytes,
                           size_t *out_length, int *code) {
    zs_in_t in = { in_bytes, *in_length };
    zs_out_t out = { out_bytes, *out_length };

    if (z->failed || flush < T2_Z_NO_FLUSH || flush > T2_Z_BLOCK) {
        *code = T2_Z_STREAM_ERROR;

        return "stream error";
    }

    if (!t2_zstream_prepare(z)) {
        z->failed = true;
        *code = T2_Z_MEM_ERROR;

        return "insufficient memory";
    }

    int r;

    z->message = NULL;

    if (z->deflating) {
        r = zs_deflate(z, flush, &in, &out);
    } else {
        if (!z->started) {
            zs_begin_inflate(z, z->mode);
            z->started = true;
        }

        r = zs_inflate(z, &in, &out);
    }

    bool moved = in.left != *in_length || out.left != *out_length;

    /* zlib's inflate() calls it a buffer error to be asked to finish and not
     * be able to, and so does either when a call changes nothing. Neither is an
     * error unless what follows says so. */
    if (r == T2_Z_OK && (!moved || (flush == T2_Z_FINISH && !z->deflating))) {
        r = T2_Z_BUF_ERROR;
    }

    if (z->deflating) {
        if (out.left != *out_length) {
            z->emitted = true;
        }

        if (r == T2_Z_STREAM_END) {
            z->complete = true;
            z->emitted = false;
        } else if (r == T2_Z_OK || r == T2_Z_BUF_ERROR) {
            z->complete = false;
        }
    }

    *in_length = in.left;
    *out_length = out.left;
    *code = r;

    /* Which of them Node treats as the end of the stream, and what it says. */
    const char *message = NULL;

    switch (r) {
    case T2_Z_OK:
    case T2_Z_BUF_ERROR:
        /* Asked to finish, with room to write into, and not finished: the
         * input stopped short. */
        if (out.left != 0 && flush == T2_Z_FINISH) {
            message = "unexpected end of file";
        }

        break;
    case T2_Z_STREAM_END:
        break;
    case T2_Z_NEED_DICT:
        message = z->dictionary ? "Bad dictionary" : "Missing dictionary";
        break;
    default:
        message = z->message ? z->message : "Zlib error";
    }

    if (message) {
        z->failed = true;
    }

    return message;
}

const char *t2_zstream_params(t2_zstream_t *z, int level, int strategy, int *code) {
    *code = T2_Z_OK;

    if (level < -1 || level > T2_Z_MAX_LEVEL || strategy < 0 || strategy > T2_Z_MAX_STRATEGY || z->failed) {
        *code = T2_Z_STREAM_ERROR;

        return "Failed to set parameters";
    }

    if (!z->deflating || (level == z->level && strategy == z->strategy)) {
        return NULL;
    }

    if (z->started && !z->ended) {
        /* A new compressor, which is what miniz has in place of changing one.
         * That is only the same stream if the old one has written everything it
         * was given and stopped on a byte, which is where a flush leaves it and
         * where Node asks. */
        bool flushed = !z->want && z->settled && (z->clean >= T2_Z_SYNC_FLUSH || !z->fed);

        if (!flushed) {
            *code = T2_Z_STREAM_ERROR;

            return "Failed to set parameters";
        }

        z->level = level;
        z->strategy = strategy;

        if (z->fed) {
            /* It starts with nothing to point back at, like after a full flush. */
            tdefl_init(&z->deflater->comp, NULL, NULL, zs_flags(z));
            z->since = 0;
        } else if (!zs_begin_deflate(z)) {
            z->failed = true;
            *code = T2_Z_STREAM_ERROR;

            return "Failed to set parameters";
        }

        return NULL;
    }

    z->level = level;
    z->strategy = strategy;

    return NULL;
}

const char *t2_zstream_reset(t2_zstream_t *z, int *code) {
    /* The header of a gzip member has gone out and cannot be taken back, so
     * Node refuses to start another before this one ends. */
    if (z->mode == T2_Z_GZIP && !z->complete && z->emitted) {
        *code = T2_Z_INCOMPLETE_FRAME;

        return "Cannot reset a gzip stream with an incomplete member; end the stream or start a new gzip compressor";
    }

    *code = T2_Z_OK;
    z->failed = false;
    z->message = NULL;
    z->started = false;
    z->ended = false;
    z->body_done = false;
    z->kind = z->mode;
    z->complete = true;
    z->emitted = false;

    return NULL;
}

uint32_t t2_zstream_crc32(uint32_t crc, const uint8_t *bytes, size_t length) {
    return (uint32_t) mz_crc32(crc, bytes, length);
}
