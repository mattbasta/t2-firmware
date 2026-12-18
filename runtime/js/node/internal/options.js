// Node's command-line options, as its own modules ask for them. The ones that can
// be given on this runtime's command line are in js/entry.js.

'use strict';

const defaults = {
    // On, where Node's is off. What the older, looser parser let through is what
    // a decade of devices and small servers send (runtime/docs/omissions.md).
    '--insecure-http-parser': true,
    '--max-http-header-size': 16 * 1024,
    '--pending-deprecation': false,
    '--use-env-proxy': false,

    // Node's, without the suites that name something we do not have.
    // Node's, less what mbedTLS is built without, and ChaCha20 before AES: the
    // Tessel's processor has nothing to help with AES, and gets four times as
    // much through (runtime/docs/phase3-plan.md has the numbers).
    '--tls-cipher-list': 'TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:' +
        'ECDHE-RSA-CHACHA20-POLY1305:ECDHE-ECDSA-CHACHA20-POLY1305:' +
        'ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:' +
        'ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:' +
        'HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA'
};

exports.getOptionValue = name => __native.cliOptions[name] ?? defaults[name];

let warned = false;

exports.getAllowUnauthorized = () => {
    const allow = process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0';

    if (allow && !warned) {
        warned = true;
        process.emitWarning('Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to \'0\' makes TLS ' +
            'connections and HTTPS requests insecure by disabling certificate verification.');
    }

    return allow;
};
