// EventTarget comes from txiki, which has no equivalent of the listener options
// Node's internals pass each other. They are plain symbols here: addEventListener
// ignores options it does not recognise, so listeners are strong and can be
// stopped by stopImmediatePropagation().

'use strict';

module.exports = {
    kEvents: Symbol('kEvents'),
    kResistStopPropagation: Symbol('kResistStopPropagation'),
    kWeakHandler: Symbol('kWeak'),
    isEventTarget: value => value instanceof EventTarget
};
