// util.inspect and util.format under Node's internal name, loaded on first use:
// these are wanted for error messages, and most programs never raise one.

'use strict';

module.exports = {
    inspect: (...args) => require('util').inspect(...args),
    format: (...args) => require('util').format(...args),

    // How many leading stack frames two traces share, for trimming the second.
    // Node's returns [length, offset]; nothing in common is always a safe answer.
    identicalSequenceRange: () => ({ len: 0, offset: 0 })
};
