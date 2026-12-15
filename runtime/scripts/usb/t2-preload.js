'use strict';
// Runs t2-cli 0.1.23 (2018, written for Node 4-8) on a current Node, without
// editing node_modules. Loaded by ./t2 with --require.
const Module = require('module');
const { EventEmitter } = require('events');

// t2-cli keeps its own `closed` flag on its USB streams. Node has since made
// `closed` a getter, so `this.closed = true` does nothing, and a USB command
// whose output ends never gets closed: t2 waits for it forever. Streams also
// destroy themselves at the end now, which t2-cli does not expect.
function era(Base) {
  function Stream(options) { Base.call(this, { ...options, autoDestroy: false, emitClose: false }); }
  Object.setPrototypeOf(Stream, Base);
  Stream.prototype = Object.create(Base.prototype, {
    constructor: { value: Stream, writable: true, configurable: true },
    closed: { value: false, writable: true, configurable: true },
  });
  return Stream;
}
let eraStreams;

// mDNS does not cross a routed network, so T2_HOST can name the board instead.
const namedBoard = () => {
  const browser = new EventEmitter();
  browser.discover = () => browser.emit('update', {
    fullname: 'T2_HOST', host: `${process.env.T2_HOST}.local`, addresses: [process.env.T2_HOST], port: 22,
  });
  browser.stop = () => {};
  setImmediate(() => browser.emit('ready'));
  return browser;
};

const load = Module._load;
Module._load = function (request, parent, isMain) {
  const exports = load.call(this, request, parent, isMain);
  if (!/[\\/]t2-cli[\\/](lib|bin)[\\/]/.test((parent && parent.filename) || '')) return exports;
  // usb 2 moved the usb 1 API under `.usb`.
  if (request === 'usb') return exports.usb;
  if (request === 'stream') {
    eraStreams = eraStreams || { ...exports, Readable: era(exports.Readable), Writable: era(exports.Writable), Duplex: era(exports.Duplex) };
    return eraStreams;
  }
  // Crashes stay on this machine.
  if (/crash-reporter$/.test(request)) exports.submit = () => Promise.resolve();
  if (request === 'mdns-js' && process.env.T2_HOST) return { ...exports, createBrowser: namedBoard, excludeInterface() {} };
  return exports;
};
