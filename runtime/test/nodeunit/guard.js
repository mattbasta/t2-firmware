// Nothing under test may touch the machine it runs on. sinon's stubs sit on
// top of these; anything that falls through to here is counted, not run.
var cp = require('child_process'), net = require('net'), fs = require('fs'), hits = [];
function block(object, name, label, allow) {
  var real = object[name];
  if (typeof real !== 'function') return;
  object[name] = function (first) {
    if (allow && allow(first)) return real.apply(this, arguments);
    hits.push(label + '.' + name + '(' + String(first && first.path || first).slice(0, 80) + ')');
    throw new Error('BLOCKED ' + hits[hits.length - 1]);
  };
}
['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork'].forEach(function (n) { block(cp, n, 'child_process'); });
['connect', 'createConnection'].forEach(function (n) { block(net, n, 'net'); });
var own = function (p) { return p === 1 || p === 2 || p === '/proc/self/oom_score_adj'; };
['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'unlink', 'unlinkSync', 'rename', 'renameSync'].forEach(function (n) { block(fs, n, 'fs', own); });
module.exports = hits;
