// Node's command-line options, as its own modules ask for them. The ones that can
// be given on this runtime's command line are in js/entry.js.

'use strict';

const defaults = {
    // On, where Node's is off. What the older, looser parser let through is what
    // a decade of devices and small servers send (runtime/docs/omissions.md).
    '--insecure-http-parser': true,
    '--max-http-header-size': 16 * 1024,
    '--use-env-proxy': false
};

exports.getOptionValue = name => __native.cliOptions[name] ?? defaults[name];
