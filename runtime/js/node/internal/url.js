// The parts of Node's lib/internal/url.js that http uses (v26.13.1, MIT). URL
// itself is txiki's, over ada — the same parser Node has.

'use strict';

const { codes: { ERR_INVALID_URL } } = require('internal/errors');
const { validateObject, kValidateObjectAllowObjects } = require('internal/validators');

// The same class, for its callers here, except that a URL it rejects is reported
// the way Node reports one.
function NodeURL(input, base) {
    try {
        return new URL(input, base);
    } catch {
        throw new ERR_INVALID_URL(input, base);
    }
}

NodeURL.canParse = (input, base) => URL.canParse(input, base);

// By shape rather than instanceof, so a URL from elsewhere counts, and the
// result of the legacy url.parse() does not.
function isURL(self) {
    return Boolean(self?.href && self.protocol && self.auth === undefined && self.path === undefined);
}

function urlToHttpOptions(url) {
    validateObject(url, 'url', kValidateObjectAllowObjects);

    const { hostname, pathname, port, username, password, search } = url;
    const options = {
        __proto__: null,
        ...url, // In case the url object was extended by the user.
        protocol: url.protocol,
        hostname: hostname && hostname[0] === '[' ? hostname.slice(1, -1) : hostname,
        hash: url.hash,
        search,
        pathname,
        path: `${pathname || ''}${search || ''}`,
        href: url.href
    };

    if (port !== '') {
        options.port = Number(port);
    }

    if (username || password) {
        options.auth = `${decodeURIComponent(username)}:${decodeURIComponent(password)}`;
    }

    return options;
}

module.exports = { URL: NodeURL, isURL, urlToHttpOptions };
