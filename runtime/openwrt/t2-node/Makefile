# OpenWrt package: the Tessel 2 JavaScript runtime, installed as /usr/bin/node.
#
# This takes the place of the `node` package in the openwrt-tessel image. It
# does not compile anything. The binary is built outside the image tree by
# runtime/scripts/build-cross.sh, with the SDK pinned in
# runtime/deps/MANIFEST.toml, and is a fully static executable — so it owes
# nothing to the image's own toolchain (gcc 4.8 and uClibc, which could not
# build it) or to any library in the image. This recipe checks that what it was
# handed is that binary, and installs it.
#
# Wiring it into openwrt-tessel is two lines; see runtime/docs/firmware.md.

include $(TOPDIR)/rules.mk

PKG_NAME:=t2-node
PKG_VERSION:=8.12.0
PKG_RELEASE:=1

# The repository this recipe lives in: three levels up, through the symlink the
# feed makes of this directory.
T2_FIRMWARE_DIR ?= $(abspath $(shell pwd -P)/../../..)
# The cross-built binary. Override to install one from somewhere else.
T2_NODE_BINARY ?= $(T2_FIRMWARE_DIR)/build/mipsel/node

# The package is this file. When it changes, the package is stale, and the
# build system has no other way to know.
PKG_FILE_DEPENDS:=$(T2_NODE_BINARY)

include $(INCLUDE_DIR)/package.mk

# Already stripped, by the toolchain that built it. The image's binutils are a
# decade older than that toolchain and have no business rewriting its output.
RSTRIP:=:
STRIP:=:

define Package/t2-node
  SECTION:=lang
  CATEGORY:=Tessel
  TITLE:=Node-compatible JavaScript runtime for the Tessel 2
  URL:=https://github.com/tessel/t2-firmware
  PROVIDES:=node
  CONFLICTS:=node
endef

define Package/t2-node/description
  A Node-shaped runtime on QuickJS and libuv, built for a board with 64 MB of
  RAM. Installed as /usr/bin/node; a single static binary with the standard
  library inside it.
endef

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)
endef

define Build/Configure
endef

# Nothing is compiled here, but a wrong binary in an image is found late and
# expensively, so refuse one now: it must exist, be a MIPS little-endian
# executable, and need no interpreter.
define Build/Compile
	@test -f "$(T2_NODE_BINARY)" || { \
		echo "t2-node: no binary at $(T2_NODE_BINARY)"; \
		echo "t2-node: build it with runtime/scripts/build-cross.sh build/sdk build/mipsel"; \
		exit 1; }
	@$(TARGET_CROSS)readelf -h "$(T2_NODE_BINARY)" | grep -q 'Machine:.*MIPS' || { \
		echo "t2-node: $(T2_NODE_BINARY) is not a MIPS executable"; exit 1; }
	@$(TARGET_CROSS)readelf -h "$(T2_NODE_BINARY)" | grep -q 'little endian' || { \
		echo "t2-node: $(T2_NODE_BINARY) is not little-endian"; exit 1; }
	@if $(TARGET_CROSS)readelf -l "$(T2_NODE_BINARY)" | grep -q 'INTERP'; then \
		echo "t2-node: $(T2_NODE_BINARY) is dynamically linked; the image has no musl to run it against"; \
		exit 1; fi
	$(CP) "$(T2_NODE_BINARY)" $(PKG_BUILD_DIR)/node
endef

define Package/t2-node/install
	$(INSTALL_DIR) $(1)/usr/bin
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/node $(1)/usr/bin/node
endef

$(eval $(call BuildPackage,t2-node))
