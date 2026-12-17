'use strict';

exports.isIPv4 = value => require('net').isIPv4(value);
exports.isIP = value => require('net').isIP(value);

// Names a method of TLSSocket's that Node calls when it has tried several
// addresses. Here the socket's handle stays the same one (TLSWrap.setParent).
exports.kReinitializeHandle = Symbol('kReinitializeHandle');
