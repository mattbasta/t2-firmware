#!/usr/bin/env node
// Layer-by-layer probe of a Tessel 2's USB vendor interface. Read-only towards
// the SoC: it never selects the flash altsetting (which holds the SoC in reset).
//   probe.js            descriptors + vendor control requests
//   probe.js pipe       ...then altsetting 2 and one `echo` through usbexecd
'use strict';
const { usb } = require('usb');
if (process.env.LIBUSB_DEBUG) usb.setDebugLevel(Number(process.env.LIBUSB_DEBUG));

const VID = 0x1209, PID = 0x7551;
const IN = usb.LIBUSB_REQUEST_TYPE_VENDOR | usb.LIBUSB_RECIPIENT_DEVICE | usb.LIBUSB_ENDPOINT_IN;
const step = (name, value) => console.log(`${name.padEnd(28)} ${value}`);
const hex = buf => Buffer.from(buf).toString('hex').replace(/(..)/g, '$1 ').trim();
const withTimeout = (promise, ms, what) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: no answer in ${ms} ms`)), ms)),
]);
const call = (object, method, ...args) => new Promise((resolve, reject) =>
  object[method](...args, (err, value) => (err ? reject(err) : resolve(value))));
const attempt = async (name, fn) => {
  try { step(name, await fn()); return true; } catch (err) { step(name, `FAILED: ${err.message}`); return false; }
};

(async () => {
  const device = usb.getDeviceList().find(d =>
    d.deviceDescriptor.idVendor === VID && d.deviceDescriptor.idProduct === PID);
  if (!device) { console.log('no Tessel (1209:7551) on USB'); process.exitCode = 2; return; }

  const dd = device.deviceDescriptor;
  step('bcdDevice', `0x${dd.bcdDevice.toString(16).padStart(4, '0')}${dd.bcdDevice >> 8 === 0 ? ' (BOOTLOADER)' : ''}`);
  step('bus/address', `${device.busNumber}/${device.deviceAddress}`);
  device.open();
  try {
    for (const [name, index] of [['manufacturer', dd.iManufacturer], ['product', dd.iProduct], ['serial', dd.iSerialNumber]]) {
      await attempt(name, () => call(device, 'getStringDescriptor', index));
    }
    const config = device.configDescriptor;
    for (const alts of config.interfaces) {
      for (const alt of alts) {
        step(`interface ${alt.bInterfaceNumber} alt ${alt.bAlternateSetting}`,
          `class 0x${alt.bInterfaceClass.toString(16)} endpoints ${alt.endpoints.map(e => '0x' + e.bEndpointAddress.toString(16)).join(' ') || '-'}`);
      }
    }
    await attempt('REQ_INFO git hash', async () => (await call(device, 'controlTransfer', IN, 0x30, 0, 0, 64)).toString());
    await attempt('REQ_OPENWRT_BOOT_STATUS', async () => hex(await call(device, 'controlTransfer', IN, 0xBC, 0, 0, 1)));

    if (process.argv[2] !== 'pipe') return;

    const intf = device.interface(0);
    if (!await attempt('claim interface 0', async () => { intf.claim(); return 'ok'; })) return;
    try {
      if (!await attempt('altsetting 0', async () => { await call(intf, 'setAltSetting', 0); return 'ok'; })) return;
      if (!await attempt('altsetting 2 (pipe)', async () => { await call(intf, 'setAltSetting', 2); return 'ok'; })) return;
      const epIn = intf.endpoints.find(e => e.direction === 'in');
      const epOut = intf.endpoints.find(e => e.direction === 'out');
      step('endpoints', `in 0x${epIn.address.toString(16)} out 0x${epOut.address.toString(16)}`);

      const received = [];
      let waiting = null;
      epIn.on('data', data => { step('  <- IN', hex(data)); received.push(data); if (waiting) waiting(); });
      epIn.on('error', err => { step('  IN error', err.message); if (waiting) waiting(err); });
      epIn.startPoll(2, 4096);
      // Collects IN data until `done(bytes)` says the answer is complete.
      const until = (done, ms, what) => withTimeout(new Promise((resolve, reject) => {
        const check = err => {
          if (err) return reject(err);
          const all = Buffer.concat(received);
          if (done(all)) { waiting = null; resolve(all); }
        };
        waiting = check; check();
      }), ms, what);
      const send = async (what, bytes) => { step(`  -> ${what}`, hex(bytes)); await withTimeout(call(epOut, 'transfer', Buffer.from(bytes)), 3000, what); };

      const ok = await attempt('usbexecd echo', async () => {
        const PID0 = 0;
        await send('OPEN', [0x01, PID0, 0, 0]);
        await until(all => all.includes(0x21), 3000, 'credit for control/stdin');
        await send('ACK_STDOUT 4096', [0x22, PID0, 0, 2, 0x00, 0x10]);
        await send('ACK_STDERR 4096', [0x23, PID0, 0, 2, 0x00, 0x10]);
        const command = Buffer.from('echo\0usbprobe-ok');
        await send('WRITE_CONTROL', [0x10, PID0, command.length >> 8, command.length & 0xFF, ...command]);
        await send('CLOSE_CONTROL', [0x30, PID0, 0, 0]);
        await send('CLOSE_STDIN', [0x31, PID0, 0, 0]);
        const all = await until(buf => buf.includes('usbprobe-ok') && buf.includes(Buffer.from([0x05, PID0])), 5000, 'echo output and exit status');
        await send('CLOSE', [0x02, PID0, 0, 0]);
        await until(buf => buf.includes(Buffer.from([0x06, PID0, 255, 0])), 3000, 'close ack');
        return `ok (${all.length} bytes back)`;
      });
      await new Promise(resolve => epIn.stopPoll(resolve));
      if (!ok) process.exitCode = 1;
    } finally {
      await call(intf, 'setAltSetting', 0).catch(() => {});
      await call(intf, 'release', true).catch(err => step('release', err.message));
    }
  } finally {
    device.close();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
