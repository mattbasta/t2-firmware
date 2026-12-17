#!/bin/sh
# Build the runtime for this machine with AddressSanitizer and UBSan, and make
# sure our own C is covered by them.
#
# Usage: runtime/scripts/build-sanitized.sh [build-dir] [cmake args...]
#   build-dir   default: build/sanitized
#
# A debug build on purpose. ASan finds leaked memory, but a leaked JS value is
# still on the engine's own list and looks reachable; only QuickJS's assertion
# in JS_FreeRuntime sees it, and that is compiled out of a release build.
#
# The result wants a lot of address space. Cap it with a cgroup if you must
# (systemd-run --user --scope -p MemoryMax=8G ...); ulimit -v stops it starting.

set -eu

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
BUILD_DIR="${1:-$REPO/build/sanitized}"
[ $# -gt 0 ] && shift

cmake -S "$REPO/runtime" -B "$BUILD_DIR" \
    -DCMAKE_BUILD_TYPE=Debug \
    -DT2_SANITIZE=ON \
    -DBUILD_WITH_WASM=OFF \
    -DBUILD_WITH_FFI=OFF \
    "$@"

cmake --build "$BUILD_DIR" --target t2-node -j"$(nproc 2>/dev/null || sysctl -n hw.ncpu)"

# Every object of ours must call into ASan. The generated bundles are data.
checked=0
for src in "$REPO"/runtime/src/*.c; do
    name="$(basename "$src")"
    [ "$name" = static_dl_stub.c ] && continue
    obj="$BUILD_DIR/CMakeFiles/t2-node.dir/src/$name.o"
    [ -f "$obj" ] || { echo "build-sanitized: no object for src/$name" >&2; exit 1; }
    nm "$obj" | grep -q __asan_ || { echo "build-sanitized: src/$name was built without ASan" >&2; exit 1; }
    checked=$((checked + 1))
done
echo "build-sanitized: $checked sources instrumented, $BUILD_DIR/node"
