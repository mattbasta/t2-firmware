// What http takes from undici: the WebSocket classes, which here are the
// platform's own globals. fetch is txiki's too, so there is no dispatcher for
// setGlobalProxyFromEnv() to replace.

'use strict';

module.exports = {
    WebSocket: globalThis.WebSocket,
    CloseEvent: globalThis.CloseEvent,
    MessageEvent: globalThis.MessageEvent,
    setGlobalDispatcher: __native.omitted('http.setGlobalProxyFromEnv', 'fetch here does not go through undici'),
    getGlobalDispatcher() {},
    EnvHttpProxyAgent: class {}
};
