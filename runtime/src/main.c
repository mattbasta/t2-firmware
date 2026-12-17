/*
 * Tessel 2 runtime — entrypoint.
 *
 * Embeds txiki.js as a library rather than patching its CLI: this binary is
 * `node`, not `tjs`. The one thing txiki does not offer an embedder is a way to
 * choose the entrypoint — TJS_Run() otherwise evaluates its own CLI bundle — so
 * the fork carries a small patch adding entry/entry_size to TJSRunOptions. See
 * runtime/docs/phase1-plan.md §1.
 *
 * SPDX-License-Identifier: MIT
 */

#include "t2.h"
#include "tjs.h"

#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <sys/stat.h>

/* Our JS bootstrap, compiled to QuickJS bytecode by runtime/scripts/build-js.sh
 * and committed as runtime/src/bundles/entry.c. */
extern const uint8_t t2__entry[];
extern const uint32_t t2__entry_size;

/* A program can be started with its standard descriptors closed, and the next
 * things opened then take their numbers. Those would be the event loop's, so
 * console.log() would write to an epoll descriptor, or to the first file the
 * script opened. Node fills the gaps with /dev/null, and so does this. */
static void t2_open_standard_fds(void) {
    for (int fd = 0; fd <= 2; fd++) {
        struct stat st;

        if (fstat(fd, &st) == 0 || errno != EBADF) {
            continue;
        }

        /* The lowest free number, which is this one. */
        if (open("/dev/null", O_RDWR) != fd) {
            abort();
        }
    }
}

int main(int argc, char **argv) {
    t2_open_standard_fds(); /* before anything else opens something */

    TJS_Initialize(argc, argv);

    TJSRunOptions options;

    TJS_DefaultOptions(&options);
    options.entry = t2__entry;
    options.entry_size = t2__entry_size;

    TJSRuntime *qrt = TJS_NewRuntimeOptions(&options);

    if (!qrt) {
        return 1;
    }

    t2_register_natives(TJS_GetJSContext(qrt));

    int exit_code = TJS_Run(qrt);

    /* Release whatever is still holding a handle open — an unref'd timer or
     * socket the script left pending, which is normal. TJS_FreeRuntime then
     * drains the loop while the engine is still alive, so their close callbacks
     * and finalizers run in order. */
    t2_teardown_all();

    TJS_FreeRuntime(qrt);

    return exit_code;
}
