'use strict';

exports.isBlob = value => typeof Blob === 'function' && value instanceof Blob;
