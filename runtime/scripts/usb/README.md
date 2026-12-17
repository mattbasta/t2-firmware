# USB tools

`npm install` here first. `npm test` needs no board.

## `t2`: t2-cli on a current Node

t2-cli 0.1.23 does not work on a current Node as published. `./t2` runs it
unmodified, with `usb` 2.x in place of 1.x and `t2-preload.js` adapting the rest:

- t2-cli's USB streams set their own `closed` flag, which Node has since made a
  read-only getter. Without the adapter, a USB command can finish on the board
  and leave `t2` waiting forever.
- Crash reports are never sent.
- `t2 restore` and `t2 update` are refused. `restore` erases the whole chip,
  writes images it downloads, and makes up a new MAC address.

Over LAN, t2-cli's `ssh2` cannot read an OpenSSH-format key. Give it a PEM copy
(and its `.pub`) as `~/.tessel/id_rsa`:

```bash
cp ~/.tessel/t2key ~/.tessel/id_rsa && cp ~/.tessel/t2key.pub ~/.tessel/id_rsa.pub && ssh-keygen -p -m PEM -P '' -N '' -f ~/.tessel/id_rsa
```

Discovery is mDNS, which does not cross a routed network or VPN. `T2_HOST` names
the board instead:

```bash
T2_HOST=192.168.1.108 runtime/scripts/usb/t2 run index.js --lan
```

The project needs an `.npmrc` (`t2 init` writes one) or `t2 run` stops.

## `probe.js`: is the USB link healthy?

Goes up one layer at a time: descriptors, the coprocessor's control requests,
then with `pipe`, one `echo` through `usbexecd`. It does not disturb Linux.

## `t2flash.js`: read and restore the flash

The SAMD21 can hold the main processor in reset and drive the SPI flash itself
(`firmware/flash.c`). This does not depend on Linux or U-Boot working, so it is
the way back from a bad firmware flash. It does depend on the SAMD21's own
firmware, so leave that alone.

Every command takes Linux down hard, as if the power were pulled. Whether the
board starts again by itself depends on the SAMD21's firmware. Before September
2016 it has no request for that, and the command ends by asking for the board to
be unplugged and plugged in again. `probe.js` shows the version; the board this
was tried on has `0.0.1-183-g723bdf9`, which is too old. Give Linux a minute to
boot before probing it. `REQ_OPENWRT_BOOT_STATUS` does not help: it stays 1 from
the boot before.

```bash
runtime/scripts/usb/t2flash.js id
```

```bash
runtime/scripts/usb/t2flash.js compare flash-full.bin
```

```bash
runtime/scripts/usb/t2flash.js restore flash-full.bin --save before.bin --yes
```

`restore` writes only the 64 KB sectors that differ and reads each one back. It
will not change U-Boot or the MAC addresses without `--boot`. If it is
interrupted the board stays in reset; run it again and it carries on.

**Tried on a real board on 2026-12-17.** `id`, `read`, `restore` and `compare`
worked, and Linux booted from what `restore` had written. Reading all 32 MB takes
about a minute. The restore was a small one, two sectors of the overlay. Erasing
and writing is the same for any other sector, but U-Boot (`--boot`) and a blank or
badly damaged chip have only been tried in the simulator.

To check a board before relying on this, in this order:

1. `probe.js pipe`
2. `t2flash.js id`, and check that the board boots again afterwards
3. `t2flash.js compare` against a backup. Only sectors in the overlay
   (from 0x1360000) should differ, because Linux writes there at every boot.
4. One `restore`.
