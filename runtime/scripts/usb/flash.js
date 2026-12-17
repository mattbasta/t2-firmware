'use strict';
// Reads and writes the Tessel 2's SPI flash through the SAMD21's flash
// altsetting (firmware/flash.c), with the main processor held in reset. This
// works whether or not Linux boots, so it is how a bricked board comes back.

const FLASH_SIZE = 32 * 1024 * 1024;
const SECTOR = 64 * 1024;
const SUBSECTOR = 4 * 1024;
const PAGE = 256;
// u-boot, its environment and the factory partition (the board's MACs).
const BOOT_REGION = 0x50000;

const CMD = {
  READ_ID: 0x9F, READ_STATUS: 0x05, CLEAR_STATUS: 0x30,
  WRITE_DISABLE: 0x04, READ_CONFIG: 0x35, READ_BANK: 0x16, WRITE_BANK: 0x17,
  READ: 0x13, PROGRAM: 0x12, ERASE_SECTOR: 0xDC, ERASE_SUBSECTOR: 0x21,
};
const SR = { WIP: 0x01, PROTECT: 0x1C, E_ERR: 0x20, P_ERR: 0x40 };

const REQ_RESET = 0xBD;
const VENDOR_OUT = 0x40;

const promised = (object, method, ...args) => new Promise((resolve, reject) =>
  object[method](...args, (err, value) => (err ? reject(err) : resolve(value))));
const isBlank = buf => buf.every(byte => byte === 0xFF);
const addressed = (command, address) => {
  const out = Buffer.alloc(5);
  out[0] = command;
  out.writeUInt32BE(address, 1);
  return out;
};

// The USB side: one altsetting, two endpoints, a four-byte header per command.
class FlashLink {
  constructor(device) { this.device = device; }

  async open() {
    this.device.open();
    this.intf = this.device.interface(0);
    this.intf.claim();
    await promised(this.intf, 'setAltSetting', 0);
    await promised(this.intf, 'setAltSetting', 1);
    this.epIn = this.intf.endpoints.find(e => e.direction === 'in');
    this.epOut = this.intf.endpoints.find(e => e.direction === 'out');
    this.epIn.timeout = this.epOut.timeout = 5000;
  }

  // Leaves flash mode. The firmware keeps the processor in reset until told
  // otherwise, which is what a half-written flash wants. Says whether the board
  // was started.
  async close({ boot }) {
    await promised(this.intf, 'setAltSetting', 0);
    await promised(this.intf, 'release', true);
    const started = boot ? await this.boot() : false;
    this.device.close();
    return started;
  }

  // The coprocessor resets itself, and power-cycles the processor as it starts.
  // Firmware older than September 2016 cannot: false, and the processor is still
  // in reset. Releasing the reset line instead is possible and not enough. It was
  // tried on a real board, which did not come back until its power was cycled.
  async boot() {
    try {
      await promised(this.device, 'controlTransfer', VENDOR_OUT, REQ_RESET, 0, 0, Buffer.alloc(0));
    } catch (err) {
      if (/STALL/.test(err.message)) return false;
      // It may be gone before it has answered.
      if (!/NO_DEVICE|IO|DISCONNECT/.test(err.message)) throw err;
    }
    return true;
  }

  async transaction(bytes, readLength = 0, writeEnable = false) {
    const header = Buffer.from([readLength & 0xFF, (readLength >> 8) & 0xFF, (readLength >> 16) & 0xFF,
      // Bit 0 asks the firmware to poll for "not busy" itself. It is never set:
      // the chip stays busy after a failed write, and the firmware would spin.
      writeEnable ? 2 : 0]);
    const out = Buffer.concat([header, bytes]);
    // The firmware waits for a short packet to end the transfer.
    if (out.length > 511 || out.length % 64 === 0) throw new RangeError(`cannot send a ${out.length}-byte transfer`);
    await promised(this.epOut, 'transfer', out);
    if (!readLength) return Buffer.alloc(0);
    const data = await promised(this.epIn, 'transfer', readLength);
    if (data.length !== readLength) throw new Error(`short read: ${data.length} of ${readLength} bytes`);
    return data;
  }
}

class Flash {
  constructor(link) { this.link = link; }

  async identify() {
    const id = await this.link.transaction(Buffer.from([CMD.READ_ID]), 6);
    const hex = id.toString('hex');
    if (!hex.startsWith('010219')) throw new Error(`unexpected flash chip ${hex} (wanted 010219, S25FL256S)`);
    if (id[4] !== 0x01) throw new Error(`unexpected sector layout in chip id ${hex} (wanted 64 KB sectors)`);
    return hex;
  }

  async status() { return (await this.link.transaction(Buffer.from([CMD.READ_STATUS]), 1))[0]; }

  async ready(what, timeout) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const status = await this.status();
      if (status & (SR.E_ERR | SR.P_ERR)) {
        // In this order: the chip ignores WRITE_DISABLE while it is busy.
        await this.link.transaction(Buffer.from([CMD.CLEAR_STATUS]));
        await this.link.transaction(Buffer.from([CMD.WRITE_DISABLE]));
        throw new Error(`${what} failed (status 0x${status.toString(16)})`);
      }
      if (!(status & SR.WIP)) return status;
      if (Date.now() > deadline) throw new Error(`${what}: chip still busy after ${timeout} ms`);
    }
  }

  async check() {
    const id = await this.identify();
    const status = await this.ready('previous operation', 5000);
    if (status & SR.PROTECT) throw new Error(`flash is write-protected (status 0x${status.toString(16)})`);
    const config = (await this.link.transaction(Buffer.from([CMD.READ_CONFIG]), 1))[0];
    if (config & 0x04) throw new Error(`4 KB sectors are at the top of this chip (config 0x${config.toString(16)})`);
    // The boot ROM reads with three-byte addresses. This register survives a
    // processor reset, so put it back if Linux left it set.
    const bank = (await this.link.transaction(Buffer.from([CMD.READ_BANK]), 1))[0];
    if (bank) await this.link.transaction(Buffer.from([CMD.WRITE_BANK, 0]));
    return id;
  }

  read(address, length) { return this.link.transaction(addressed(CMD.READ, address), length); }

  async program(address, page) {
    if (address % PAGE || page.length !== PAGE) throw new RangeError('programs whole pages only');
    await this.link.transaction(Buffer.concat([addressed(CMD.PROGRAM, address), page]), 0, true);
    await this.ready(`program at 0x${address.toString(16)}`, 1000);
  }

  async eraseSector(address) {
    if (address % SECTOR) throw new RangeError('erases whole sectors only');
    // The first 128 KB is made of 4 KB sectors, which have their own command.
    // Sent to the wrong kind of sector it is ignored without an error, so
    // nothing counts as written until writeSector has read it back.
    const small = address < 2 * SECTOR;
    const step = small ? SUBSECTOR : SECTOR;
    for (let at = address; at < address + SECTOR; at += step) {
      await this.link.transaction(addressed(small ? CMD.ERASE_SUBSECTOR : CMD.ERASE_SECTOR, at), 0, true);
      await this.ready(`erase at 0x${at.toString(16)}`, 5000);
    }
  }

  async readAll(onProgress = () => {}) {
    const image = Buffer.alloc(FLASH_SIZE);
    for (let at = 0; at < FLASH_SIZE; at += SECTOR) {
      (await this.read(at, SECTOR)).copy(image, at);
      onProgress(at + SECTOR, FLASH_SIZE);
    }
    return image;
  }

  // Makes one sector match `wanted`, given what it holds now.
  async writeSector(address, current, wanted) {
    const pages = [];
    for (let at = 0; at < SECTOR; at += PAGE) {
      if (!current.subarray(at, at + PAGE).equals(wanted.subarray(at, at + PAGE))) pages.push(at);
    }
    // A page is programmed once per erase; only blank pages can skip it.
    if (pages.some(at => !isBlank(current.subarray(at, at + PAGE)))) {
      await this.eraseSector(address);
      pages.length = 0;
      for (let at = 0; at < SECTOR; at += PAGE) pages.push(at);
    }
    for (const at of pages) {
      const page = wanted.subarray(at, at + PAGE);
      if (!isBlank(page)) await this.program(address + at, page);
    }
    const back = await this.read(address, SECTOR);
    if (!back.equals(wanted)) throw new Error(`sector 0x${address.toString(16)} does not read back as written`);
  }
}

function differingSectors(a, b) {
  const out = [];
  for (let at = 0; at < FLASH_SIZE; at += SECTOR) {
    if (!a.subarray(at, at + SECTOR).equals(b.subarray(at, at + SECTOR))) out.push(at);
  }
  return out;
}

// Refuses anything that is not a whole-flash image of this kind of board.
function checkImage(image) {
  if (image.length !== FLASH_SIZE) throw new Error(`image is ${image.length} bytes, not ${FLASH_SIZE}`);
  if (!image.subarray(0, 0x30000).includes('U-Boot')) throw new Error('image has no U-Boot at 0x0');
  if (image.readUInt32BE(0x40000) !== 0x20760301) throw new Error('image has no factory partition at 0x40000');
  if (image.readUInt32BE(BOOT_REGION) !== 0x27051956) throw new Error('image has no kernel at 0x50000');
}

async function restore(flash, current, image, { boot = false, onStart = () => {}, onProgress = () => {} } = {}) {
  checkImage(image);
  const sectors = differingSectors(current, image);
  const early = sectors.filter(at => at < BOOT_REGION);
  if (early.length && !boot) {
    throw new Error(`the bootloader/MAC region differs at ${early.map(at => '0x' + at.toString(16)).join(', ')}; nothing written`);
  }
  if (sectors.length) onStart();
  for (const [index, at] of sectors.entries()) {
    await flash.writeSector(at, current.subarray(at, at + SECTOR), image.subarray(at, at + SECTOR));
    onProgress(index + 1, sectors.length);
  }
  return sectors.length;
}

module.exports = { FlashLink, Flash, restore, checkImage, differingSectors, FLASH_SIZE, SECTOR, SUBSECTOR, PAGE, BOOT_REGION, CMD, SR };
