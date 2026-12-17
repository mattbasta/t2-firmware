// There is no tracing agent, so every category is off and trace() is never called.

'use strict';

module.exports = {
    categoryEnabledChecker: () => () => false,
    nodeTraceEventCategory: name => name,
    trace() {}
};
