# Putting the runtime in a firmware image

The Tessel 2 image is built by
[openwrt-tessel](https://github.com/tessel/openwrt-tessel), an OpenWrt Chaos
Calmer tree. Its `node` package compiles Node 8.11.3 — a 14.4 MB binary, the
largest thing in the image. `runtime/openwrt/t2-node` is the package that takes
its place.

## What the package does

It installs one file, `/usr/bin/node`, and compiles nothing.

The binary comes from `runtime/scripts/build-cross.sh`, which uses the SDK
pinned in `runtime/deps/MANIFEST.toml` and produces a fully static executable.
That is why it can be dropped into this image at all: the image's own toolchain
is gcc 4.8 with uClibc, which could not build the runtime, and a static binary
needs nothing from it — no libc, no libstdc++, no OpenSSL. The same file runs on
the stock 2016 firmware, which is how it was tested on the board.

Before installing, the recipe checks that what it was handed is a MIPS,
little-endian executable with no dynamic interpreter, and fails the build if
not. It also turns off the image's strip step for this package: the binary is
already stripped, and binutils a decade older than the toolchain that produced
it should not be rewriting it. The file in the image is byte-for-byte the file
`build-cross.sh` wrote.

`require('tessel')` needs nothing from this package. The library is installed
as `/usr/lib/node/tessel.js` by `tessel-tools`, and the runtime finds it there
because `$PREFIX/lib/node` is one of Node's global folders.

## Wiring it in

Two lines in openwrt-tessel. They are on the `t2-node-runtime` branch of
[mattbasta/openwrt-tessel](https://github.com/mattbasta/openwrt-tessel/tree/t2-node-runtime),
a fork of the tree above; nothing else there differs from it.

`feeds.conf` — a feed that points at this directory's `openwrt` folder. The path
is relative to `openwrt/feeds` inside that tree, like the two feeds already
there, so this repository has to be checked out beside it, as `t2-firmware`:

```
src-link t2 ../../../t2-firmware/runtime/openwrt
```

Checked out somewhere else, a link named `t2-firmware` beside openwrt-tessel
does as well. The build machine has one.

`config.mk` — select it in place of Node:

```
-PACKAGES += node
+PACKAGES += t2-node
```

Then build the binary and the image:

```
runtime/scripts/build-cross.sh build/sdk build/mipsel     # in t2-firmware
make world                                                # in openwrt-tessel
```

The recipe looks for the binary at `build/mipsel/node` in this repository. To
install one from somewhere else, set `T2_NODE_BINARY`. It is declared as a
dependency of the package, so rebuilding the binary and running `make world`
again is enough to get it into the image.

Measured on the build machine: the image is 15,466,500 bytes with this package
and 16,777,220 with Node 8.11.3, and an incremental `make world` after the
binary changes takes under a minute.

`t2-node` declares that it provides and conflicts with `node`, so the two cannot
both be selected. `npm` depends on the real `node` package and is not in the
image; it was not in the stock one either.

## Before flashing one

Flashing rewrites the overlay, and the board's only working way in today is SSH
over Wi-Fi — both of which live there. What survives depends on how it is
flashed:

- **`sysupgrade <image>`** keeps the files on its preserve list and restores
  them after the write. On this board that list (`sysupgrade -l`) includes
  `/etc/dropbear/authorized_keys`, the host keys, `/etc/config/wireless` and
  `/etc/config/network`, so the board should come back reachable.
- **`sysupgrade -n`**, or any path that does not preserve settings, does not.
  What is left then is USB — `t2-cli`, whose handshake with this board is the
  open item at the end of [phase2-plan.md](phase2-plan.md) §8.

Either way it is a write to the firmware partition with no second copy, so do
it with someone at the board. None of this has been done yet: the image has
been built and inspected, not flashed.

Installing the binary alone, which is how the board runs it today, has no such
risk: copy it over `/usr/bin/node`. The stock Node 4.2.1 stays underneath in
`/rom`, and removing the overlay's copy — or a factory reset — brings it back.

```
cat build/mipsel/node | ssh root@<board> 'cat > /usr/bin/node.new && chmod 755 /usr/bin/node.new && mv /usr/bin/node.new /usr/bin/node'
```
