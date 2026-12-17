'use strict';

exports.toBuf = (value, encoding) => (typeof value === 'string' ? Buffer.from(value, encoding) : value);
