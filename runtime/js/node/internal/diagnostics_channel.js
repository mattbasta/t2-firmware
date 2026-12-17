// node:diagnostics_channel is not implemented, so nobody can be subscribed to
// the channels Node's own modules publish on.

'use strict';

const silent = { hasSubscribers: false, publish() {} };

exports.channel = () => silent;
