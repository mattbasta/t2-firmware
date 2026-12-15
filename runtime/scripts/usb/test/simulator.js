'use strict';
// A Tessel 2 as seen over USB: the flash half of firmware/flash.c and usb.c in
// front of an S25FL256S. Anything the real pair would hang on times out here.

const { CMD, SR, SECTOR, SUBSECTOR, PAGE } = require('../flash');
const error = name => Object.assign(new Error(`LIBUSB_${name}`), { errno: 1 });

class Chip {
  constructor(memory) {
    this.memory = memory;
    this.id = Buffer.from('0102194d0180', 'hex');
    this.status = 0;
    this.writeEnabled = false;
    this.busyPolls = 0;       // how many status reads an operation stays busy for
    this.pending = 0;
    this.failNext = null;     // { command, bit } makes the next such command fail
    this.stuckBits = null;    // { address, mask } a cell that never erases
    this.config = 0;
    this.bank = 0;
    this.log = [];
  }

  begin(name) { this.log.push(name); this.status |= SR.WIP; this.pending = this.busyPolls; this.writeEnabled = false; }

  fail(bit) { this.status |= SR.WIP | bit; this.pending = Infinity; }

  // One chip-select cycle: command bytes in, `count` bytes out.
  select(bytes, count) {
    const command = bytes[0];
    if (command === CMD.READ_STATUS) {
      return Buffer.alloc(count).map(() => {
        const now = this.status;
        if ((this.status & SR.WIP) && this.pending-- <= 0) this.status &= ~SR.WIP;
        return now;
      });
    }
    if (command === CMD.CLEAR_STATUS) { this.status &= ~(SR.WIP | SR.E_ERR | SR.P_ERR); this.pending = 0; return Buffer.alloc(count); }
    // A busy chip ignores everything else; reads float high.
    if (this.status & SR.WIP) return Buffer.alloc(count, 0xFF);
    if (command === 0x06) { this.writeEnabled = true; return Buffer.alloc(count); }
    if (command === CMD.WRITE_DISABLE) { this.writeEnabled = false; return Buffer.alloc(count); }
    if (command === CMD.READ_CONFIG) return Buffer.alloc(count, this.config);
    if (command === CMD.READ_BANK) return Buffer.alloc(count, this.bank);
    if (command === CMD.WRITE_BANK) { this.bank = bytes[1]; return Buffer.alloc(count); }
    if (command === CMD.READ_ID) return Buffer.concat([this.id, Buffer.alloc(count)]).subarray(0, count);

    const address = bytes.readUInt32BE(1);
    if (command === CMD.READ) return Buffer.from(this.memory.subarray(address, address + count));
    if (!this.writeEnabled) return Buffer.alloc(count);
    if (this.failNext && this.failNext.command === command) {
      const { bit } = this.failNext;
      this.failNext = null;
      this.fail(bit);
      return Buffer.alloc(count);
    }
    if (command === CMD.PROGRAM) {
      if (this.status & SR.PROTECT) { this.fail(SR.P_ERR); return Buffer.alloc(count); }
      this.begin(`program ${address.toString(16)}`);
      const base = address - (address % PAGE);
      bytes.subarray(5).forEach((byte, i) => { this.memory[base + ((address + i) % PAGE)] &= byte; });
    } else if (command === CMD.ERASE_SECTOR || command === CMD.ERASE_SUBSECTOR) {
      const small = command === CMD.ERASE_SUBSECTOR;
      if (this.status & SR.PROTECT) { this.fail(SR.E_ERR); return Buffer.alloc(count); }
      // A 4 KB erase aimed at a 64 KB sector is dropped without an error.
      if (small && address >= 2 * SECTOR) return Buffer.alloc(count);
      this.begin(`erase ${address.toString(16)}`);
      const size = small ? SUBSECTOR : SECTOR;
      const base = address - (address % size);
      this.memory.fill(0xFF, base, base + size);
      if (this.stuckBits && this.stuckBits.address >= base && this.stuckBits.address < base + size) {
        this.memory[this.stuckBits.address] &= ~this.stuckBits.mask;
      }
    } else {
      throw new Error(`the chip was sent an unexpected command 0x${command.toString(16)}`);
    }
    return Buffer.alloc(count);
  }
}

class Board {
  constructor(memory, { hasReset = false } = {}) {
    this.chip = new Chip(memory);
    this.hasReset = hasReset;
    this.alt = 0;
    this.held = false;        // is the main processor held in reset?
    this.unplugAfter = Infinity;
    this.reply = null;
    this.isOpen = false;
  }

  open() { this.isOpen = true; }
  close() { if (this.claimed) throw new Error('closed with the interface claimed'); this.isOpen = false; }

  interface() {
    const board = this;
    return {
      claim() { board.claimed = true; },
      release(_, done) { board.claimed = false; done.call(this); },
      setAltSetting(alt, done) {
        board.alt = alt;
        if (alt === 1) board.held = true;
        this.endpoints = alt === 1 ? [
          { direction: 'in', transfer: (length, cb) => board.in(length, cb) },
          { direction: 'out', transfer: (data, cb) => board.out(data, cb) },
        ] : [];
        done.call(this);
      },
      endpoints: [],
    };
  }

  out(data, done) {
    if (this.alt !== 1) return done(error('TRANSFER_STALL'));
    if (this.unplugAfter-- <= 0) return done(error('TRANSFER_NO_DEVICE'));
    if (data.length < 4 || data.length > 511 || data.length % 64 === 0 || this.reply) return done(error('TRANSFER_TIMED_OUT'));
    const count = data[0] | data[1] << 8 | data[2] << 16;
    if ((data[3] & 1) && (this.chip.status & SR.WIP) && this.chip.pending === Infinity) return done(error('TRANSFER_TIMED_OUT'));
    if (data[3] & 2) this.chip.select(Buffer.from([0x06]), 0);
    const reply = this.chip.select(data.subarray(4), count);
    this.reply = count ? reply : null;
    setImmediate(done, undefined, data.length);
  }

  in(length, done) {
    if (!this.reply || this.reply.length !== length) return done(error('TRANSFER_TIMED_OUT'));
    const { reply } = this;
    this.reply = null;
    setImmediate(done, undefined, reply);
  }

  controlTransfer(type, request, value, index, _data, done) {
    if (type !== 0x40) return done(error('TRANSFER_STALL'));
    if (request === 0xBD && this.hasReset) { this.held = false; return done(error('TRANSFER_NO_DEVICE')); }
    if (request === 0x10 && index === 0) { this.held = !value; return done(); }
    return done(error('TRANSFER_STALL'));
  }
}

module.exports = { Board, Chip };
