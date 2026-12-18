/*
 * Tessel 2 runtime — deflate, zlib and gzip streams. See zstream.c.
 *
 * SPDX-License-Identifier: MIT
 */

#ifndef T2_ZSTREAM_H
#define T2_ZSTREAM_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* What a stream is, numbered as Node numbers them. */
enum {
    T2_Z_DEFLATE = 1,
    T2_Z_INFLATE,
    T2_Z_GZIP,
    T2_Z_GUNZIP,
    T2_Z_DEFLATERAW,
    T2_Z_INFLATERAW,
    T2_Z_UNZIP /* gzip or zlib, whichever it turns out to be */
};

/* How hard to push what has been written out of the other end, as zlib numbers
 * them. */
enum {
    T2_Z_NO_FLUSH,
    T2_Z_PARTIAL_FLUSH,
    T2_Z_SYNC_FLUSH,
    T2_Z_FULL_FLUSH,
    T2_Z_FINISH,
    T2_Z_BLOCK
};

/* zlib's return codes, and two that are Node's and have names instead. */
enum {
    T2_Z_OK = 0,
    T2_Z_STREAM_END = 1,
    T2_Z_NEED_DICT = 2,
    T2_Z_STREAM_ERROR = -2,
    T2_Z_DATA_ERROR = -3,
    T2_Z_MEM_ERROR = -4,
    T2_Z_BUF_ERROR = -5,
    T2_Z_INCOMPLETE_FRAME = -100 /* ERR_ZLIB_INCOMPLETE_FRAME */
};

enum {
    T2_Z_MAX_LEVEL = 9,
    T2_Z_MAX_STRATEGY = 4,
    T2_Z_MIN_WINDOW_BITS = 8,
    T2_Z_MAX_WINDOW_BITS = 15
};

typedef struct t2_zstream t2_zstream_t;

/* NULL when there is no memory for it, or for arguments node:zlib would have
 * refused. window_bits is 8 to 15, or 0 when decompressing to take what the
 * stream says. The dictionary is copied. */
t2_zstream_t *t2_zstream_new(int mode, int window_bits, int level, int strategy, const uint8_t *dictionary,
                             size_t dictionary_length, bool reject_garbage);
void t2_zstream_free(t2_zstream_t *z);

/* Allocates what run() will need, which is most of what a stream costs: 43 KB
 * to decompress and a few times that to compress. Left until there is something
 * to do, and separate so that run() itself allocates nothing. False when there
 * is no memory. */
bool t2_zstream_prepare(t2_zstream_t *z);

/* Takes input and gives output until one of them runs out. *in_length and
 * *out_length go in as what is there and come out as what is left. Sets *code
 * and returns NULL, or what went wrong, after which the stream is finished.
 *
 * Touches nothing but its arguments, so it can run on any thread, one call at a
 * time for each stream. */
const char *t2_zstream_run(t2_zstream_t *z, int flush, const uint8_t *in, size_t *in_length, uint8_t *out,
                           size_t *out_length, int *code);

/* Both only between runs. */
const char *t2_zstream_params(t2_zstream_t *z, int level, int strategy, int *code);
const char *t2_zstream_reset(t2_zstream_t *z, int *code);

uint32_t t2_zstream_crc32(uint32_t crc, const uint8_t *bytes, size_t length);

#endif
