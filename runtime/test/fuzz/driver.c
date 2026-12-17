/*
 * A small coverage-guided fuzzer.
 *
 * libFuzzer does this better and needs clang, which the build otherwise does
 * not. gcc will call __sanitizer_cov_trace_pc() on every edge, and that is
 * enough to steer by. The target is written to libFuzzer's interface, so the
 * day there is a clang, this file is what goes.
 *
 * Usage: fuzz-http [-seconds=N] [-runs=N] [-seed=N] [-save=DIR] PATH...
 *
 *   PATH is a file or a directory of them. With neither -seconds nor -runs each
 *   is run once and nothing else happens, which is how a crash is reproduced
 *   and how the corpus is replayed.
 *
 * An input that crashes, or takes ten seconds, is written to ./crash-<hash>.
 * -save keeps the inputs that reached something new.
 *
 * SPDX-License-Identifier: MIT
 */

#include <dirent.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define MAX_BYTES 4096
#define MAP_SIZE (1 << 16)
#define MAX_CORPUS 20000

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size);
/* Words worth inserting. Ends with NULL. */
extern const char *const t2_fuzz_words[];

void __sanitizer_set_death_callback(void (*callback)(void));

typedef struct {
    uint8_t *data;
    size_t size;
} input_t;

static input_t corpus[MAX_CORPUS];
static size_t corpus_size;
static input_t current;
static const char *save_dir;

/* --- coverage ---------------------------------------------------------------- */

static uint8_t hits[MAP_SIZE];
static uint8_t seen[MAP_SIZE];
static uintptr_t previous;

void __sanitizer_cov_trace_pc(void) {
    uintptr_t pc = (uintptr_t) __builtin_return_address(0);
    uint32_t edge = (uint32_t) ((pc ^ (previous << 1)) * 0x9e3779b1u) >> 16;

    previous = pc;

    if (hits[edge] != 255) {
        hits[edge]++;
    }
}

/* Once, twice, a few times, many: the difference between going round a loop
 * twelve times and thirteen is not worth an entry. */
static uint8_t bucket(uint8_t n) {
    return n == 0 ? 0 : n == 1 ? 1 : n == 2 ? 2 : n < 8 ? 4 : n < 32 ? 8 : n < 128 ? 16 : 32;
}

static int take_new_coverage(void) {
    int found = 0;

    for (size_t i = 0; i < MAP_SIZE; i++) {
        uint8_t b = bucket(hits[i]);

        if (b & ~seen[i]) {
            seen[i] |= b;
            found = 1;
        }
    }

    return found;
}

/* --- running one ------------------------------------------------------------- */

static uint32_t hash(const uint8_t *data, size_t size) {
    uint32_t h = 2166136261u;

    for (size_t i = 0; i < size; i++) {
        h = (h ^ data[i]) * 16777619u;
    }

    return h;
}

static void write_input(const char *dir, const char *prefix, const input_t *in) {
    char path[1024];

    snprintf(path, sizeof(path), "%s/%s%08x", dir, prefix, hash(in->data, in->size));

    FILE *f = fopen(path, "wb");

    if (f) {
        fwrite(in->data, 1, in->size, f);
        fclose(f);
        fprintf(stderr, "fuzz: wrote %s (%zu bytes)\n", path, in->size);
    }
}

static void on_death(void) {
    if (current.data) {
        write_input(".", "crash-", &current);
        current.data = NULL;
    }
}

/* gcc links UBSan as a library of its own, which does not know about the death
 * callback. Aborting gets its failures here by way of the signal. */
const char *__ubsan_default_options(void) {
    return "abort_on_error=1:print_stacktrace=1";
}

static void on_signal(int signum) {
    fprintf(stderr, "fuzz: %s\n", signum == SIGALRM ? "ten seconds and still going" : "aborted");
    on_death();
    _exit(1);
}

static int run(const uint8_t *data, size_t size) {
    current = (input_t) { (uint8_t *) data, size };
    memset(hits, 0, sizeof(hits));
    previous = 0;

    alarm(10);
    LLVMFuzzerTestOneInput(data, size);
    alarm(0);
    current.data = NULL;

    return take_new_coverage();
}

static void keep(const uint8_t *data, size_t size) {
    if (corpus_size == MAX_CORPUS) {
        return;
    }

    input_t in = { malloc(size ? size : 1), size };

    memcpy(in.data, data, size);
    corpus[corpus_size++] = in;
}

static void load(const char *path) {
    struct stat st;

    if (stat(path, &st) != 0) {
        perror(path);
        exit(2);
    }

    if (S_ISDIR(st.st_mode)) {
        DIR *dir = opendir(path);

        for (struct dirent *e; dir && (e = readdir(dir));) {
            if (e->d_name[0] != '.') {
                char child[1024];

                snprintf(child, sizeof(child), "%s/%s", path, e->d_name);
                load(child);
            }
        }

        if (dir) {
            closedir(dir);
        }

        return;
    }

    static uint8_t buf[1 << 20];
    FILE *f = fopen(path, "rb");
    size_t size = f ? fread(buf, 1, sizeof(buf), f) : 0;

    if (f) {
        fclose(f);
    }

    run(buf, size);
    keep(buf, size);
}

/* --- changing one ------------------------------------------------------------ */

static uint64_t state;

static uint32_t rnd(uint32_t n) {
    state ^= state << 13;
    state ^= state >> 7;
    state ^= state << 17;

    return n ? (uint32_t) (state >> 32) % n : 0;
}

static size_t insert(uint8_t *buf, size_t size, size_t at, const uint8_t *what, size_t len) {
    if (size + len > MAX_BYTES) {
        return size;
    }

    memmove(buf + at + len, buf + at, size - at);
    memcpy(buf + at, what, len);

    return size + len;
}

static size_t mutate(uint8_t *buf, size_t size) {
    static const uint8_t odd[] = { 0, 1, 9, 10, 13, 32, 34, 44, 58, 59, 127, 128, 255 };
    uint8_t piece[256];
    size_t at = rnd(size + 1), len;

    switch (rnd(9)) {
        case 0:
            if (size) {
                buf[at % size] ^= 1 << rnd(8);
            }
            return size;
        case 1:
            if (size) {
                buf[at % size] = rnd(2) ? odd[rnd(sizeof(odd))] : rnd(256);
            }
            return size;
        case 2: /* remove a run */
            len = rnd(rnd(4) ? 8 : 128) + 1;
            if (at + len > size) {
                return size;
            }
            memmove(buf + at, buf + at + len, size - at - len);
            return size - len;
        case 3: /* repeat a run */
            len = rnd(rnd(4) ? 16 : sizeof(piece)) + 1;
            if (at + len > size) {
                return size;
            }
            memcpy(piece, buf + at, len);
            return insert(buf, size, rnd(size + 1), piece, len);
        case 4: /* a run from something else */
        {
            const input_t *other = &corpus[rnd(corpus_size)];
            size_t from = rnd(other->size + 1);

            len = rnd(sizeof(piece));
            if (from + len > other->size) {
                len = other->size - from;
            }
            return insert(buf, size, at, other->data + from, len);
        }
        case 5: /* a digit: lengths and versions */
            for (size_t i = at; i < size; i++) {
                if (buf[i] >= '0' && buf[i] <= '9') {
                    buf[i] = '0' + rnd(10);
                    break;
                }
            }
            return size;
        case 6: /* the settings at the front */
            if (size) {
                buf[rnd(size < 16 ? size : 16)] = "0123456789abcdef"[rnd(16)];
            }
            return size;
        default: {
            size_t words = 0;

            while (t2_fuzz_words[words]) {
                words++;
            }

            const char *word = t2_fuzz_words[rnd(words)];

            return insert(buf, size, at, (const uint8_t *) word, strlen(word));
        }
    }
}

int main(int argc, char **argv) {
    long seconds = 0, runs = 0;

    state = (uint64_t) time(NULL) << 20 ^ (uint64_t) getpid();

    __sanitizer_set_death_callback(on_death);
    signal(SIGABRT, on_signal);
    signal(SIGALRM, on_signal);

    for (int i = 1; i < argc; i++) {
        if (!strncmp(argv[i], "-seconds=", 9)) {
            seconds = atol(argv[i] + 9);
        } else if (!strncmp(argv[i], "-runs=", 6)) {
            runs = atol(argv[i] + 6);
        } else if (!strncmp(argv[i], "-seed=", 6)) {
            state = strtoull(argv[i] + 6, NULL, 10);
        } else if (!strncmp(argv[i], "-save=", 6)) {
            save_dir = argv[i] + 6;
        } else if (argv[i][0] == '-') {
            fprintf(stderr, "fuzz: what is %s?\n", argv[i]);
            return 2;
        }
    }

    state = state * 2 + 1; /* xorshift cannot leave zero */

    unsigned long long seed = state / 2;

    for (int i = 1; i < argc; i++) {
        if (argv[i][0] != '-') {
            load(argv[i]);
        }
    }

    if (corpus_size == 0) {
        keep((const uint8_t *) "", 0);
    }

    fprintf(stderr, "fuzz: %zu inputs replayed\n", corpus_size);

    time_t start = time(NULL);
    long done = 0;
    size_t given = corpus_size;

    while ((runs && done < runs) || (seconds && time(NULL) - start < seconds)) {
        static uint8_t buf[MAX_BYTES];
        /* Half the time one of the newer ones, which are less explored. */
        size_t pick = corpus_size > 32 && rnd(2) ? corpus_size - 1 - rnd(32) : rnd(corpus_size);
        size_t size = corpus[pick].size < MAX_BYTES ? corpus[pick].size : MAX_BYTES;

        memcpy(buf, corpus[pick].data, size);

        for (uint32_t n = 1 + rnd(rnd(3) ? 3 : 16); n > 0; n--) {
            size = mutate(buf, size);
        }

        if (run(buf, size)) {
            keep(buf, size);

            if (save_dir) {
                write_input(save_dir, "", &corpus[corpus_size - 1]);
            }
        }

        done++;
    }

    if (done) {
        size_t edges = 0;

        for (size_t i = 0; i < MAP_SIZE; i++) {
            edges += seen[i] != 0;
        }

        fprintf(stderr, "fuzz: %ld runs in %lds, %zu new inputs, %zu edges, seed %llu\n", done,
                (long) (time(NULL) - start), corpus_size - given, edges, seed);
    }

    return 0;
}
