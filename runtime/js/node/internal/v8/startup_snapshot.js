// There are no snapshots here, so nothing is ever being built into one.

'use strict';

exports.namespace = {
    addDeserializeCallback() {},
    addSerializeCallback() {},
    isBuildingSnapshot: () => false
};
