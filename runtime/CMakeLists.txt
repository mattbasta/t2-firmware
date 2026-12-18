cmake_minimum_required(VERSION 3.16)
project(t2-runtime LANGUAGES C CXX)

# The Tessel 2 runtime builds on txiki.js (runtime/deps/txiki.js, our fork as a
# submodule) and adds its own sources around it. See runtime/DEPENDENCIES.md.

option(T2_STATIC_DL_STUB
    "Link a dlsym() stub: required for static musl binaries on MIPS, where libc's dlsym crashes"
    OFF)

option(T2_STACK_PROTECTOR
    "A canary in every function with a buffer on its stack: a write past the end stops the process"
    ON)

# Everything, and not only ours: most of the code that parses anything is not.
# It costs 94 KB and about 3% of HTTP throughput on the board. Trapping on array
# bounds and zeroing every local were measured with it, at 172 KB and 7%, and
# left out.
if(T2_STACK_PROTECTOR AND CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
    add_compile_options(-fstack-protector-strong)
endif()

option(T2_SANITIZE
    "Build everything with AddressSanitizer and UBSan; see docs/c-rules.md. Never for the board"
    OFF)

# The flags our own targets need. txiki sets its sanitizer flags at the scope of
# its own directory, so they reach its sources and its CLI and stop there: with
# BUILD_WITH_ASAN alone our C is compiled without them, and a clean run says
# nothing about it. scripts/build-sanitized.sh checks that this holds.
add_library(t2-flags INTERFACE)
if(T2_SANITIZE)
    set(BUILD_WITH_ASAN ON CACHE BOOL "" FORCE)
    set(BUILD_WITH_UBSAN ON CACHE BOOL "" FORCE)
    set(BUILD_WITH_MIMALLOC OFF CACHE BOOL "" FORCE)
    set(T2_SANITIZE_FLAGS -fsanitize=address,undefined -fno-sanitize-recover=all -fno-omit-frame-pointer)
    target_compile_options(t2-flags INTERFACE ${T2_SANITIZE_FLAGS})
    target_link_options(t2-flags INTERFACE ${T2_SANITIZE_FLAGS})

    # txiki builds with -Werror, and the sanitizers change what gcc can see of
    # a strncpy() that is correct.
    if(CMAKE_C_COMPILER_ID STREQUAL "GNU")
        add_compile_options(-Wno-stringop-truncation)
    endif()
endif()

# Lets tls.c look up the root certificate a connection needs instead of parsing
# all of them. It changes the layout of mbedTLS's structs, so everything that
# includes its headers has to be told, txiki and libwebsockets included.
add_compile_definitions(MBEDTLS_X509_TRUSTED_CERTIFICATE_CALLBACK)

# Where mbedTLS gets its randomness without glibc. Its default, /dev/random, waits
# for minutes at a time on the kernel the Tessel has. The other one does not wait
# even when it should, just after booting; t2_crypto_ready() in src/tls.c does.
add_compile_definitions(MBEDTLS_PLATFORM_DEV_RANDOM="/dev/urandom")

add_subdirectory(deps/txiki.js)

# miniz asserts, at the end of a stream, that it has not read past it. A stream
# can be written that makes it (runtime/docs/omissions.md, zlib), so in a debug
# build that is a way to stop the process from outside. zstream.c checks the
# same thing and refuses the stream.
target_compile_definitions(miniz PRIVATE NDEBUG)

# `node`: txiki's core linked as a library, with our own entrypoint on top —
# embedding rather than a patched copy of its CLI. The one seam txiki does not
# offer an embedder is the choice of entrypoint, which the fork's patch 0002 adds
# to TJSRunOptions. See runtime/docs/phase1-plan.md §1.
add_executable(t2-node
    src/main.c
    src/natives.c
    src/own.c
    src/fs.c
    src/constants.c
    src/net.c
    src/timers.c
    src/process.c
    src/os.c
    src/http.c
    src/tls.c
    src/crypto.c
    src/zlib.c
    src/zstream.c
    deps/llhttp/src/api.c
    deps/llhttp/src/http.c
    deps/llhttp/src/llhttp.c
    src/bundles/entry.c
    src/bundles/core_modules.c
)
target_include_directories(t2-node PRIVATE src deps/llhttp/include)
# For cacert.h, the one private header of txiki's we use: the root certificates
# are already in the binary, and a second copy would be 220 KB.
target_include_directories(t2-node PRIVATE deps/txiki.js/src)
target_link_libraries(t2-node tjs t2-flags)
set_target_properties(t2-node PROPERTIES
    C_STANDARD 11
    C_STANDARD_REQUIRED ON
    OUTPUT_NAME node
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)

if(T2_STATIC_DL_STUB)
    target_sources(tjs-cli PRIVATE src/static_dl_stub.c)
    target_sources(t2-node PRIVATE src/static_dl_stub.c)
endif()

# txiki applies its size options to its own CLI target only, so ours has to opt
# in explicitly. Without the link half of this the binary carries every unused
# function in the archives: it measured 1.2 MB larger than the same build with
# --gc-sections, for a change that added 114 KB of bytecode.
if(BUILD_WITH_GC_SECTIONS)
    target_compile_options(t2-node PRIVATE -ffunction-sections -fdata-sections)

    if(MSVC)
        target_link_options(t2-node PRIVATE /OPT:REF /OPT:ICF)
    elseif(APPLE)
        target_link_options(t2-node PRIVATE -Wl,-dead_strip)
    else()
        target_link_options(t2-node PRIVATE -Wl,--gc-sections)
    endif()
endif()

# txiki strips only its own CLI; do the same for ours when the option is on.
if(BUILD_WITH_STRIP AND CMAKE_STRIP)
    add_custom_command(TARGET t2-node POST_BUILD
        COMMAND ${CMAKE_STRIP} $<TARGET_FILE:t2-node>)
endif()

set_target_properties(tjs-cli PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}")

# The HTTP parser on its own, fed by runtime/test/fuzz/driver.c. Sanitized
# builds only: without them a fuzzer only finds what crashes.
if(T2_SANITIZE)
    add_executable(t2-fuzz-http EXCLUDE_FROM_ALL
        test/fuzz/http.c
        test/fuzz/driver.c
        src/http.c
        src/own.c
        deps/llhttp/src/api.c
        deps/llhttp/src/http.c
        deps/llhttp/src/llhttp.c
    )
    target_include_directories(t2-fuzz-http PRIVATE src deps/llhttp/include)
    target_link_libraries(t2-fuzz-http tjs t2-flags)
    set_target_properties(t2-fuzz-http PROPERTIES
        C_STANDARD 11
        OUTPUT_NAME fuzz-http
        RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
    )
    # Coverage of what is being fuzzed, which is what the driver steers by.
    set_source_files_properties(
        src/http.c deps/llhttp/src/api.c deps/llhttp/src/http.c deps/llhttp/src/llhttp.c
        TARGET_DIRECTORY t2-fuzz-http
        PROPERTIES COMPILE_OPTIONS "$<$<STREQUAL:$<TARGET_PROPERTY:NAME>,t2-fuzz-http>:-fsanitize-coverage=trace-pc>"
    )

    # The compression streams, checked against the system's zlib: what one
    # writes the other must read. zlib is here only as the reference, and is in
    # nothing that ships. miniz is compiled in rather than linked so that the
    # driver can see where in it an input went.
    find_package(ZLIB)
    if(ZLIB_FOUND)
        add_executable(t2-fuzz-zlib EXCLUDE_FROM_ALL
            test/fuzz/zlib.c
            test/fuzz/driver.c
            src/zstream.c
            deps/txiki.js/deps/miniz/miniz.c
        )
        target_include_directories(t2-fuzz-zlib PRIVATE src deps/txiki.js/deps/miniz)
        target_compile_definitions(t2-fuzz-zlib PRIVATE $<TARGET_PROPERTY:miniz,INTERFACE_COMPILE_DEFINITIONS>)
        # As the runtime has it: see above.
        set_source_files_properties(deps/txiki.js/deps/miniz/miniz.c
            TARGET_DIRECTORY t2-fuzz-zlib PROPERTIES COMPILE_DEFINITIONS NDEBUG)
        target_link_libraries(t2-fuzz-zlib ZLIB::ZLIB t2-flags)
        # The sanitized build is a debug build for the engine's sake. Here that
        # only makes a slow compressor slower, and fewer inputs get tried.
        target_compile_options(t2-fuzz-zlib PRIVATE -O1)
        set_target_properties(t2-fuzz-zlib PROPERTIES
            C_STANDARD 11
            OUTPUT_NAME fuzz-zlib
            RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
        )
        set_source_files_properties(
            src/zstream.c deps/txiki.js/deps/miniz/miniz.c
            TARGET_DIRECTORY t2-fuzz-zlib
            PROPERTIES COMPILE_OPTIONS "$<$<STREQUAL:$<TARGET_PROPERTY:NAME>,t2-fuzz-zlib>:-fsanitize-coverage=trace-pc>"
        )
    endif()
endif()
