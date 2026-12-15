'use strict';
// t2-cli's own USB code against a pretend board: does a command run, end and
// get closed on this Node? Without t2-preload.js this hangs.
const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't2-usb-'));
try {
  fs.writeFileSync(path.join(tmp, 'uci'), '#!/bin/sh\necho Tessel-PRETEND\n', { mode: 0o755 });
  const { stdout, stderr, status, error } = spawnSync(path.join(__dirname, '..', 't2'), ['list', '--usb', '--timeout', '1'], {
    encoding: 'utf8', timeout: 20000,
    env: { ...process.env, HOME: tmp, PATH: `${tmp}:${process.env.PATH}`, NODE_OPTIONS: `--require "${path.join(__dirname, 'usbexecd.js')}"` },
  });
  assert(!error, `${error && error.code}: t2 said ${stdout}${stderr}`);
  assert.match(stdout + stderr, /USB\tTessel-PRETEND/);
  assert.strictEqual(status, 0);
  for (const command of ['restore', 'update']) {
    assert.strictEqual(spawnSync(path.join(__dirname, '..', 't2'), [command]).status, 2);
  }
  console.log('ok   t2 list --usb over the pretend cable');
} finally {
  fs.rmSync(tmp, { recursive: true });
}
