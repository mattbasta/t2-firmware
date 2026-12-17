// Node's command-line options, as its own modules ask for them. This runtime
// has no such flags (runtime/docs/omissions.md), so every answer is the default.

'use strict';

const defaults = {
    '--insecure-http-parser': false,
    '--max-http-header-size': 16 * 1024,
    '--use-env-proxy': false
};

exports.getOptionValue = name => defaults[name];
