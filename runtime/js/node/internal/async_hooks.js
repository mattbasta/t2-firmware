// There are no async hooks here (runtime/docs/omissions.md), so nothing is
// tracked and every scope is simply a call.

'use strict';

module.exports = {
    enabledHooksExist: () => false,
    defaultTriggerAsyncIdScope: (id, fn, ...args) => fn(...args),
    getOrSetAsyncId: () => 0,
    symbols: {
        async_id_symbol: Symbol('asyncId'),
        owner_symbol: Symbol('owner')
    },

    AsyncResource: class AsyncResource {
        constructor(type) {
            this.type = type;
        }

        runInAsyncScope(fn, thisArg, ...args) {
            return Reflect.apply(fn, thisArg, args);
        }

        emitDestroy() {
            return this;
        }

        asyncId() {
            return 0;
        }

        triggerAsyncId() {
            return 0;
        }
    }
};
