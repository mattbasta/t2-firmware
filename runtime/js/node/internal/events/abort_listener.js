// Run a listener when a signal aborts, or on the next microtask if it already
// has. Node's builds a trusted Event by hand for that second case, through
// EventTarget internals this runtime does not have; an ordinary one carries the
// same information.

'use strict';

const { codes: { ERR_INVALID_ARG_TYPE } } = require('internal/errors');
const { validateAbortSignal, validateFunction } = require('internal/validators');
const { SymbolDispose } = primordials;

function addAbortListener(signal, listener) {
    if (signal === undefined) {
        throw new ERR_INVALID_ARG_TYPE('signal', 'AbortSignal', signal);
    }

    validateAbortSignal(signal, 'signal');
    validateFunction(listener, 'listener');

    let live = true;

    if (signal.aborted) {
        queueMicrotask(() => {
            if (live) {
                listener(new Event('abort'));
            }
        });
    } else {
        signal.addEventListener('abort', listener, { once: true });
    }

    return {
        __proto__: null,
        [SymbolDispose]() {
            live = false;
            signal.removeEventListener('abort', listener);
        }
    };
}

module.exports = { __proto__: null, addAbortListener };
