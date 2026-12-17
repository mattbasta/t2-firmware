'use strict';
// node test/flash.js [whole-flash image]   Uses a made-up image without one.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Board } = require('./simulator');
const { main } = require('../t2flash');
const { FlashLink, FLASH_SIZE, SECTOR, CMD, SR } = require('../flash');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't2flash-'));
const imageFile = path.join(tmp, 'image.bin');
let image;
if (process.argv[2]) image = fs.readFileSync(process.argv[2]);
else {
  image = Buffer.alloc(FLASH_SIZE, 0xFF);
  for (let at = 0; at < FLASH_SIZE * 0.8; at += 4) image.writeUInt32LE((at * 2654435761) >>> 0, at);
  image.write('U-Boot 1.1.3', 0x100);
  image.writeUInt32BE(0x20760301, 0x40000);
  image.writeUInt32BE(0x27051956, 0x50000);
}
fs.writeFileSync(imageFile, image);

let count = 0;
const fresh = () => path.join(tmp, `save-${count++}.bin`);
const run = async (board, ...args) => {
  const lines = [];
  let code, err;
  try { code = await main(args, board, line => lines.push(line)); } catch (e) { err = e; }
  return { code, err, text: lines.join('\n') };
};
const doRestore = (board, ...more) => run(board, 'restore', imageFile, '--save', fresh(), '--yes', ...more);
const damaged = (...sectors) => {
  const memory = Buffer.from(image);
  for (const at of sectors) for (let i = 0; i < SECTOR; i += 7) memory[at + i] ^= 0x5A;
  return memory;
};

const tests = {
  async 'id reads the chip and boots the board again'() {
    const board = new Board(Buffer.from(image));
    const { code, text } = await run(board, 'id');
    assert.strictEqual(code, 0);
    assert.match(text, /chip 0102194d0180/);
    assert.match(text, /factory partition 20760301/);
    assert.strictEqual(board.held, false);
    assert.deepStrictEqual(board.chip.log, []);
  },
  async 'boots, or stays in reset and says so on firmware without the reset request'() {
    for (const hasReset of [true, false]) {
      const board = new Board(Buffer.from(image), { hasReset });
      const { text } = await run(board, 'boot');
      assert.strictEqual(board.held, !hasReset);
      assert.strictEqual(/NOT booted: unplug/.test(text), !hasReset);
      assert.strictEqual(board.isOpen, false);
    }
  },
  async 'restores on firmware without the reset request, and then asks to be replugged'() {
    const board = new Board(damaged(0x1360000), { hasReset: false });
    const { code, text } = await doRestore(board);
    assert.strictEqual(code, 0);
    assert(board.chip.memory.equals(image));
    assert.match(text, /restored; every sector/);
    assert.match(text, /NOT booted: unplug/);
    assert.doesNotMatch(text, /incomplete/);
  },
  async 'read copies the whole flash and will not overwrite a file'() {
    const board = new Board(Buffer.from(image));
    const file = fresh();
    assert.strictEqual((await run(board, 'read', file)).code, 0);
    assert(fs.readFileSync(file).equals(image));
    assert.match((await run(board, 'read', file)).err.message, /already exists/);
  },
  async 'compare writes nothing'() {
    const board = new Board(damaged(0x100000));
    const { code, text } = await run(board, 'compare', imageFile);
    assert.strictEqual(code, 1);
    assert.match(text, /1 of 512 sectors differ\n {2}0x0100000/);
    assert.deepStrictEqual(board.chip.log, []);
  },
  async 'restore writes only what differs, and saves what was there'() {
    const before = damaged(0x50000, 0x1230000);
    const board = new Board(Buffer.from(before));
    board.chip.busyPolls = 2;
    const file = fresh();
    const { code, err } = await run(board, 'restore', imageFile, '--save', file, '--yes');
    assert.ifError(err);
    assert.strictEqual(code, 0);
    assert(board.chip.memory.equals(image));
    assert(fs.readFileSync(file).equals(before));
    assert.deepStrictEqual(board.chip.log.filter(l => l.startsWith('erase')), ['erase 50000', 'erase 1230000']);
    assert.strictEqual(board.held, false);
  },
  async 'restores a blank chip, bootloader included'() {
    const board = new Board(Buffer.alloc(FLASH_SIZE, 0xFF));
    const { err } = await doRestore(board, '--boot');
    assert.ifError(err);
    assert(board.chip.memory.equals(image));
  },
  async 'restores a chip full of garbage, including the 4 KB sectors'() {
    const board = new Board(Buffer.alloc(FLASH_SIZE, 0x00));
    const { err } = await doRestore(board, '--boot');
    assert.ifError(err);
    assert(board.chip.memory.equals(image));
    assert.strictEqual(board.chip.log.filter(l => l.startsWith('erase')).length, 32 + 510);
  },
  async 'leaves the bootloader region alone unless told'() {
    const before = damaged(0x40000, 0x100000);
    const board = new Board(Buffer.from(before));
    const { err } = await doRestore(board);
    assert.match(err.message, /nothing written/);
    assert(board.chip.memory.equals(before));
    assert.strictEqual(board.held, false);
  },
  async 'an unplugged cable keeps the board in reset, and a rerun finishes'() {
    const board = new Board(damaged(0x100000, 0x200000, 0x300000));
    board.unplugAfter = 512 + 6 + 400;
    const first = await doRestore(board);
    assert.match(first.err.message, /NO_DEVICE/);
    assert.match(first.text, /NOT booted/);
    assert.strictEqual(board.held, true);
    assert(!board.chip.memory.equals(image));
    board.unplugAfter = Infinity;
    board.reply = null;
    assert.strictEqual((await doRestore(board)).code, 0);
    assert(board.chip.memory.equals(image));
    assert.strictEqual(board.held, false);
  },
  async 'a failed program or erase is reported, cleared and recoverable'() {
    for (const [command, bit] of [[CMD.PROGRAM, SR.P_ERR], [CMD.ERASE_SECTOR, SR.E_ERR]]) {
      const board = new Board(damaged(0x100000));
      board.chip.failNext = { command, bit };
      const first = await doRestore(board);
      assert.match(first.err.message, /failed \(status/);
      assert.strictEqual(board.chip.status, 0);
      assert.strictEqual(board.chip.writeEnabled, false);
      assert.strictEqual((await doRestore(board)).code, 0);
      assert(board.chip.memory.equals(image));
    }
  },
  async 'a cell that will not erase is caught by the readback'() {
    const at = image.indexOf(0xFF, 0x100000);
    const board = new Board(damaged(at - (at % SECTOR)));
    board.chip.stuckBits = { address: at, mask: 0x10 };
    const { err, text } = await doRestore(board);
    assert.match(err.message, /does not read back/);
    assert.match(text, /NOT booted/);
  },
  async 'refuses the wrong chip, layout, protection or image before writing'() {
    const refusals = [
      [b => { b.chip.id = Buffer.from('0102194d0080', 'hex'); }, /sector layout/],
      [b => { b.chip.id = Buffer.from('ef4019000000', 'hex'); }, /unexpected flash chip/],
      [b => { b.chip.config = 4; }, /top of this chip/],
      [b => { b.chip.status = SR.PROTECT; }, /write-protected/],
    ];
    for (const [spoil, message] of refusals) {
      const board = new Board(damaged(0x100000));
      spoil(board);
      assert.match((await doRestore(board)).err.message, message);
      assert.deepStrictEqual(board.chip.log, []);
      assert.strictEqual(board.held, false);
    }
    const short = path.join(tmp, 'short.bin');
    fs.writeFileSync(short, image.subarray(0x50000));
    const board = new Board(Buffer.from(image));
    const { err } = await run(board, 'restore', short, '--save', fresh(), '--yes');
    assert.match(err.message, /image is/);
    assert.strictEqual(board.isOpen, false);
  },
  async 'clears a bank register the boot ROM would trip over'() {
    const board = new Board(Buffer.from(image));
    board.chip.bank = 0x80;
    await run(board, 'id');
    assert.strictEqual(board.chip.bank, 0);
  },
  async 'restore without --yes or --save does not touch the board'() {
    const board = new Board(damaged(0x100000));
    assert.strictEqual((await run(board, 'restore', imageFile, '--yes')).code, 2);
    assert.strictEqual((await run(board, 'restore', imageFile, '--save', fresh())).code, 2);
    assert.strictEqual(board.held, false);
  },
  async 'never sends a transfer the firmware would wait on'() {
    const link = new FlashLink(new Board(Buffer.from(image)));
    await link.open();
    for (const size of [60, 124, 508]) await assert.rejects(link.transaction(Buffer.alloc(size)), /cannot send/);
  },
};

(async () => {
  let failed = 0;
  for (const [name, test] of Object.entries(tests)) {
    try { await test(); console.log(`ok   ${name}`); } catch (err) { failed++; console.log(`FAIL ${name}\n${err.stack}`); }
  }
  fs.rmSync(tmp, { recursive: true });
  console.log(failed ? `${failed} failed` : `all ${Object.keys(tests).length} passed`);
  process.exitCode = failed ? 1 : 0;
})();
