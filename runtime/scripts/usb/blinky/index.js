// Blinks the green and blue LEDs in opposition, ten times, then exits.
var tessel = require('tessel');
var left = 10;
console.log('node', process.version, 'quickjs', process.versions.quickjs);
tessel.led[2].on();
var timer = setInterval(function () {
  tessel.led[2].toggle();
  tessel.led[3].toggle();
  console.log('blink', --left);
  if (left) return;
  clearInterval(timer);
  tessel.led[2].off();
  tessel.led[3].off();
}, 500);
