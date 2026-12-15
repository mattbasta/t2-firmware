// nodeunit's own core, without its reporters: one line per failing test.
var hits = require('./guard');
var core = require('nodeunit/lib/core'), path = require('path');
try { require('fs').writeFileSync('/proc/self/oom_score_adj', '1000'); } catch (e) {}
global.IS_TEST_ENV = true;
var only = process.argv[2] ? [process.argv[2]] : ['disable-port-initialization.js', 'tessel.js'];
var totals = { tests: 0, failedTests: 0, assertions: 0, failed: 0 }, started = Date.now(), done = false;
process.on('exit', function (code) { if (!done) console.log('EXITED EARLY, code', code, JSON.stringify(totals), 'in', current); });
var current;
(function next() {
  var file = only.shift();
  if (!file) { done = true; console.log('reached the guard:', hits.length, hits.slice(0, 5).join(' ')); console.log(process.version, JSON.stringify(totals), (Date.now() - started) + ' ms', Math.round(process.memoryUsage().rss / 1048576) + ' MB'); return process.exit(totals.failedTests ? 1 : 0); }
  core.runModule(file, require(path.join(__dirname, 'test/unit', file)), {
    testStart: function (name) { current = String(name); },
    testDone: function (name, a) {
      totals.tests++; totals.assertions += a.length; totals.failed += a.failures();
      if (!a.failures()) return;
      totals.failedTests++;
      a.forEach(function (x) { if (x.failed()) console.log('FAIL', String(name), '|', String(x.error && (x.error.message || x.error)).split('\n')[0].slice(0, 160)); });
    }
  }, next);
}());
