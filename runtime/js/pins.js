// Buffers that C is in the middle of using cannot be detached.
//
// A reference to a typed array keeps the object alive but not its memory:
// transfer(), resize() and a transfer list all take that away from under it. If
// a read is in progress when that happens, libuv writes into memory that has
// been given to something else. So the native side keeps a list of the buffers
// it holds pointers into (t2_pin_t, runtime/src/own.h), and everything that
// detaches asks here first.
//
// Node lets these succeed, because V8's buffers are reference-counted below the
// object. QuickJS's are not. The era this runtime is for had none of these
// methods, so the cost is an exception in code nobody has written yet.

export function installPins(isPinned) {
    function check(buffer) {
        if (isPinned(buffer)) {
            throw new TypeError('Cannot detach an ArrayBuffer while I/O is using it');
        }
    }

    // Wrapped in place, keeping everything about the original that can be seen.
    function wrap(target, name, make) {
        const descriptor = target && Object.getOwnPropertyDescriptor(target, name);

        if (typeof descriptor?.value !== 'function') {
            return;
        }

        const original = descriptor.value;
        const replacement = make(original)[name];

        Object.defineProperty(replacement, 'length', { value: original.length, configurable: true });
        Object.defineProperty(target, name, { ...descriptor, value: replacement });
    }

    for (const name of ['resize', 'transfer', 'transferToFixedLength', 'transferToImmutable']) {
        wrap(ArrayBuffer.prototype, name, original => ({
            [name](length) {
                // Converted before the check: the conversion can run code, and
                // that code can start a read.
                const args = length === undefined ? [] : [+length];

                check(this);

                return Reflect.apply(original, this, args);
            }
        }));
    }

    // (value, [transferred, ...]) or (value, { transfer: [...] })
    for (const [target, name] of [
        [globalThis, 'structuredClone'],
        [globalThis.MessagePort?.prototype, 'postMessage'],
        [globalThis.Worker?.prototype, 'postMessage']
    ]) {
        wrap(target, name, original => ({
            [name](...args) {
                const options = args[1];
                const given = typeof options?.[Symbol.iterator] === 'function' ? options : options?.transfer;

                if (given !== undefined && given !== null) {
                    const list = [...given];

                    list.forEach(check);
                    args[1] = given === options ? list : { ...options, transfer: list };
                }

                return Reflect.apply(original, this, args);
            }
        }));
    }
}
