#!/usr/bin/env node
'use strict';
const fs = require('fs');
const { FlashLink, Flash, restore, checkImage, differingSectors } = require('./flash');

const USAGE = `usage: t2flash.js <command>
Every command takes Linux on the board down hard, and boots it again at the end
or says that it needs to be unplugged and plugged in to boot.

  id                      identify the flash chip and read one sector
  read <file>             copy the whole flash to a new file
  compare <image>         list the sectors that differ from a whole-flash image
  restore <image> --save <file> --yes
                          write the sectors that differ. --save keeps a copy of
                          the flash as it was, in a new file
    --boot                allow changes to U-Boot and the MAC addresses
  boot                    leave flash mode and start the board`;

const progress = what => {
  let last = -1;
  return (done, total) => {
    const percent = Math.floor(done * 100 / total);
    if (percent === last || (!process.stderr.isTTY && percent % 10)) return;
    last = percent;
    process.stderr.write(process.stderr.isTTY ? `\r${what} ${percent}%${done === total ? '\n' : ''}` : `${what} ${percent}%\n`);
  };
};
const list = sectors => sectors.map(at => `  0x${at.toString(16).padStart(7, '0')}`).join('\n');

// Runs one command against a board. Returns the exit code.
async function main(argv, device, print = console.log) {
  const args = [...argv];
  const flag = name => { const at = args.indexOf(name); return at >= 0 && !!args.splice(at, 1); };
  const option = name => { const at = args.indexOf(name); return at >= 0 ? args.splice(at, 2)[1] : undefined; };
  const save = option('--save');
  const yes = flag('--yes');
  const boot = flag('--boot');
  const [command, file, ...extra] = args;
  const takesFile = ['read', 'compare', 'restore'].includes(command);
  if (!(takesFile || ['id', 'boot'].includes(command)) || takesFile !== !!file || extra.length) { print(USAGE); return 2; }
  if (command === 'restore' && !(save && yes)) { print('restore needs --save <file> and --yes; try compare first'); return 2; }

  // Everything that can be refused is refused before the board goes down.
  let image;
  if (command === 'compare' || command === 'restore') { image = fs.readFileSync(file); checkImage(image); }
  const output = command === 'read' ? file : save;
  if (output && fs.existsSync(output)) throw new Error(`${output} already exists`);
  if (!device) device = findBoard();

  const link = new FlashLink(device);
  const flash = new Flash(link);
  let writing = false;
  try {
    await link.open();
    if (command === 'boot') return 0;
    print(`chip ${await flash.check()}`);
    if (command === 'id') {
      const sector = await flash.read(0x40000, 64);
      print(`factory partition ${sector.subarray(0, 10).toString('hex')}`);
      return 0;
    }
    const current = await flash.readAll(progress('reading'));
    if (output) {
      fs.writeFileSync(output, current, { flag: 'wx' });
      print(`flash saved to ${output}`);
    }
    if (command === 'read') return 0;
    const sectors = differingSectors(current, image);
    print(`${sectors.length} of 512 sectors differ${sectors.length ? '\n' + list(sectors) : ''}`);
    if (command === 'compare') return sectors.length ? 1 : 0;
    await restore(flash, current, image, {
      boot,
      onStart: () => { writing = true; },
      onProgress: progress('writing'),
    });
    writing = false;
    print('restored; every sector written was read back and matches');
    return 0;
  } finally {
    // Never boot a half-written flash: the board waits in reset for a retry.
    const started = await link.close({ boot: !writing }).catch(err => print(`closing: ${err.message}`));
    if (!writing && !started) print('NOT booted: unplug the board, wait ten seconds and plug it in again.');
    if (writing) print('NOT booted: the flash is incomplete. Run restore again; it resumes where it stopped.');
  }
}

function findBoard() {
  const { usb } = require('usb');
  const boards = usb.getDeviceList().filter(({ deviceDescriptor: d }) => d.idVendor === 0x1209 && d.idProduct === 0x7551);
  if (boards.length !== 1) throw new Error(`found ${boards.length} Tessels on USB, need exactly one`);
  if (boards[0].deviceDescriptor.bcdDevice >> 8 === 0) throw new Error('the Tessel is in its USB bootloader, not its firmware');
  return boards[0];
}

module.exports = { main };

if (require.main === module) {
  // Stopping midway would leave the board in reset with nothing said about it.
  process.on('SIGINT', () => process.stderr.write('\nfinishing; unplug the board to stop it now\n'));
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, err => { console.error(`error: ${err.message}`); process.exitCode = 1; });
}
