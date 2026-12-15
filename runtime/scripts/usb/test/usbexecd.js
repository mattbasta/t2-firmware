'use strict';
// A Tessel on a pretend USB cable, for t2-cli: the board's half of
// soc/usbexecd.c, running each command on this machine, or through
// T2_FAKE_EXEC (`ssh board`, say) if that is set.
const { EventEmitter } = require('events');
const { spawn } = require('child_process');

const PIPE = 32768, MAX_WRITE = 255;
const quote = arg => `'${arg.replace(/'/g, `'\\''`)}'`;

class Device {
  constructor() {
    this.deviceDescriptor = { idVendor: 0x1209, idProduct: 0x7551, bcdDevice: 0x0111, iSerialNumber: 3 };
    this.processes = {};
    this.queue = [];
    this.received = Buffer.alloc(0);
    const device = this;
    this.epIn = Object.assign(new EventEmitter(), {
      direction: 'in', pollActive: false,
      startPoll() { this.pollActive = true; device.flush(); },
      stopPoll(done) {
        if (!this.pollActive) throw new Error('Polling is not active.');
        this.pollActive = false;
        if (done) this.once('end', done);
        setImmediate(() => this.emit('end'));
      },
    });
    this.epOut = {
      direction: 'out',
      transfer(data, done) { setImmediate(() => { device.feed(data); done.call(this, undefined, data.length); }); },
    };
  }

  open() {}
  close() {}
  getStringDescriptor(_, done) { setImmediate(done, undefined, 'FAKE'); }
  interface() {
    const { epIn, epOut } = this;
    this.intf = this.intf || {
      endpoints: [], claim() {}, release(_, done) { setImmediate(done); },
      setAltSetting(alt, done) { this.endpoints = alt === 2 ? [epIn, epOut] : []; setImmediate(() => done.call(this)); },
    };
    return this.intf;
  }

  send(...parts) { this.queue.push(Buffer.concat(parts.map(part => Buffer.from(part)))); setImmediate(() => this.flush()); }
  flush() { while (this.epIn.pollActive && this.queue.length) this.epIn.emit('data', this.queue.shift()); }
  credit(role, id, count) { const size = Buffer.alloc(4); size.writeUInt32LE(count); this.send([0x20 + role, id, 0, 4], size); }

  feed(data) {
    this.received = Buffer.concat([this.received, data]);
    while (this.received.length >= 4) {
      const [command, id, arg, length] = this.received;
      const size = { 1: arg << 8 | length, 2: length }[command >> 4] || 0;
      if (this.received.length < 4 + size) return;
      const payload = Buffer.from(this.received.subarray(4, 4 + size));
      this.received = this.received.subarray(4 + size);
      this.handle(command, id, payload);
    }
  }

  handle(command, id, payload) {
    const p = this.processes[id];
    // usbexecd exits on either of these.
    if (!p !== (command === 0x01)) throw new Error(`command 0x${command.toString(16)} for process ${id} would stop usbexecd`);
    if (command === 0x01) {
      this.processes[id] = { control: [], stdin: [], credit: [], output: { 2: [], 3: [] }, ended: {} };
      this.credit(0, id, PIPE);
      this.credit(1, id, PIPE);
    } else if (command === 0x02) { delete this.processes[id]; this.send([0x06, id, 255, 0]);
    } else if (command === 0x03) { if (p.child) p.child.kill('SIGKILL');
    } else if (command === 0x10) { p.control.push(payload); this.credit(0, id, payload.length);
    } else if (command === 0x11) { if (p.child) p.child.stdin.write(payload); else p.stdin.push(payload); this.credit(1, id, payload.length);
    } else if (command === 0x22 || command === 0x23) {
      p.credit[command & 3] = (p.credit[command & 3] || 0) + payload.readUInt32LE(0);
      this.pump(id, p, command & 3);
    } else if (command === 0x30) { this.start(id, p);
    } else if (command === 0x31) { p.eof = true; if (p.child) p.child.stdin.end(); }
  }

  start(id, p) {
    const argv = Buffer.concat(p.control).toString().split('\0').map(quote).join(' ');
    const through = process.env.T2_FAKE_EXEC;
    p.child = spawn('sh', ['-c', through ? `${through} ${quote(argv)}` : argv]);
    p.child.stdin.on('error', () => {});
    p.stdin.forEach(data => p.child.stdin.write(data));
    if (p.eof) p.child.stdin.end();
    for (const [stream, role] of [[p.child.stdout, 2], [p.child.stderr, 3]]) {
      stream.on('data', data => { p.output[role].push(data); this.pump(id, p, role); });
      stream.on('end', () => { p.ended[role] = true; this.pump(id, p, role); });
    }
    // usbexecd can report the exit before or after the output closes. This is
    // the harder order for t2-cli: it has to notice the output ending by itself.
    p.child.on('exit', (code, signal) => {
      this.send([0x05, id, signal ? 9 : code, 0]);
      p.exited = true;
      setTimeout(() => { this.pump(id, p, 2); this.pump(id, p, 3); }, 50);
    });
  }

  pump(id, p, role) {
    const waiting = p.output[role];
    while (waiting.length && p.credit[role] > 0) {
      const size = Math.min(waiting[0].length, p.credit[role], MAX_WRITE);
      this.send([0x10 + role, id, 0, size], waiting[0].subarray(0, size));
      p.credit[role] -= size;
      waiting[0] = waiting[0].subarray(size);
      if (!waiting[0].length) waiting.shift();
    }
    if (p.exited && p.ended[role] === true && !waiting.length) { p.ended[role] = 'told'; this.send([0x30 + role, id, 0, 0]); }
  }
}

// Loaded with --require, this takes the place of the `usb` package.
const device = new Device();
const usb = Object.assign(new EventEmitter(), { getDeviceList: () => [device] });
const Module = require('module');
const load = Module._load;
Module._load = function (request, ...rest) { return request === 'usb' ? { usb } : load.call(this, request, ...rest); };
