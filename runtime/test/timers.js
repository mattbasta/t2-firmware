// Timers — Node's Timeout and Immediate objects.
//
// Differential: every assertion must hold on stock Node as well.
//
//   runtime/test/run.sh <node>        # this runtime
//   node runtime/test/timers.js       # the reference

'use strict';

const util = require('util');
const timers = require('timers');

let fail = 0;
const eq = (actual, expected, label) => {
    if (String(actual) !== String(expected)) {
        fail++;
        console.log('FAIL', label, '->', actual, '!=', expected);
    }
};

const throwsCode = (fn, code, label) => {
    try {
        fn();
        fail++;
        console.log('FAIL', label, '-> did not throw');
    } catch (err) {
        eq(err.code, code, label);
    }
};

// --- the object, which is the API --------------------------------------------

const t = setTimeout(() => {}, 10000);

eq(typeof t, 'object', 'setTimeout returns an object');
eq(typeof t.ref, 'function', 'Timeout.ref');
eq(typeof t.unref, 'function', 'Timeout.unref');
eq(typeof t.hasRef, 'function', 'Timeout.hasRef');
eq(typeof t.refresh, 'function', 'Timeout.refresh');
eq(t.hasRef(), true, 'a new timer holds the loop');
eq(t.unref(), t, 'unref returns the timer');
eq(t.hasRef(), false, 'hasRef after unref');
eq(t.ref(), t, 'ref returns the timer');
eq(t.hasRef(), true, 'hasRef after ref');
eq(typeof +t, 'number', 'a Timeout converts to a numeric id');
eq(+t > 0, true, 'the id is positive');
clearTimeout(t);

// --- validation ----------------------------------------------------------------

throwsCode(() => setTimeout('not a function', 1), 'ERR_INVALID_ARG_TYPE', 'setTimeout rejects a non-function');
throwsCode(() => setInterval(undefined, 1), 'ERR_INVALID_ARG_TYPE', 'setInterval rejects a non-function');
throwsCode(() => setImmediate(null), 'ERR_INVALID_ARG_TYPE', 'setImmediate rejects a non-function');
eq(clearTimeout(undefined), undefined, 'clearTimeout(undefined) is harmless');
eq(clearTimeout({}), undefined, 'clearTimeout of a non-timer is harmless');

// --- the timers module is the same functions -----------------------------------

eq(timers.setTimeout, setTimeout, 'timers.setTimeout is the global');
eq(timers.setImmediate, setImmediate, 'timers.setImmediate is the global');

const order = [];
const done = [];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
    // arguments pass through
    done.push(new Promise(resolve => setTimeout((a, b) => resolve(a + b), 1, 'x', 'y')));
    eq(await done.pop(), 'xy', 'setTimeout passes extra arguments');

    // clearTimeout by object, and by the numeric id
    let fired = 0;
    const a = setTimeout(() => fired++, 5);
    const b = setTimeout(() => fired++, 5);

    clearTimeout(a);
    clearTimeout(+b);
    await wait(30);
    eq(fired, 0, 'clearTimeout cancels by object and by id');

    // setInterval repeats until cleared
    let ticks = 0;

    await new Promise(resolve => {
        const iv = setInterval(() => {
            if (++ticks === 3) {
                clearInterval(iv);
                resolve();
            }
        }, 2);
    });
    await wait(20);
    eq(ticks, 3, 'setInterval stops when cleared from its own callback');

    // refresh restarts the countdown
    const started = Date.now();
    let elapsed = 0;

    await new Promise(resolve => {
        const r = setTimeout(() => {
            elapsed = Date.now() - started;
            resolve();
        }, 60);

        setTimeout(() => r.refresh(), 40);
    });
    eq(elapsed >= 90, true, `refresh pushes the deadline out (${elapsed} ms)`);

    // Microtasks drain between two timers due at the same moment.
    await new Promise(resolve => {
        setTimeout(() => {
            order.push('t1');
            Promise.resolve().then(() => order.push('t1-micro'));
            process.nextTick(() => order.push('t1-tick'));
        }, 5);
        setTimeout(() => {
            order.push('t2');
            resolve();
        }, 5);
    });
    eq(order.join(','), 't1,t1-tick,t1-micro,t2', 'ticks and promise jobs run between timers');

    // An immediate queued by an immediate waits for the next turn.
    const imm = [];

    await new Promise(resolve => {
        setImmediate(() => {
            imm.push('a');
            setImmediate(() => {
                imm.push('c');
                resolve();
            });
        });
        setImmediate(() => imm.push('b'));
    });
    eq(imm.join(','), 'a,b,c', 'immediates run in order; nested ones wait a turn');

    const i = setImmediate(() => imm.push('never'));

    eq(typeof i.hasRef, 'function', 'Immediate.hasRef');
    eq(i.hasRef(), true, 'a new immediate holds the loop');
    eq(i.unref(), i, 'Immediate.unref returns the immediate');
    eq(i.hasRef(), false, 'Immediate hasRef after unref');
    clearImmediate(i);
    await wait(10);
    eq(imm.includes('never'), false, 'clearImmediate cancels');

    // setImmediate passes arguments
    eq(await new Promise(resolve => setImmediate((x, y) => resolve(x * y), 6, 7)), 42, 'setImmediate passes arguments');

    // util.promisify has a documented shape for both
    eq(await util.promisify(setTimeout)(1, 'value'), 'value', 'promisify(setTimeout) resolves with the value');
    eq(await util.promisify(setImmediate)('now'), 'now', 'promisify(setImmediate) resolves with the value');

    // refresh() restarts a timer that has fired, but not one that was cleared.
    let refires = 0;
    const again = setTimeout(() => refires++, 1);
    const cleared = setTimeout(() => refires += 100, 1);

    clearTimeout(cleared);
    cleared.refresh();
    await new Promise(resolve => setTimeout(resolve, 15));
    again.refresh();
    await new Promise(resolve => setTimeout(resolve, 15));
    eq(refires, 2, 'refresh() re-arms a fired timer and leaves a cleared one alone');

    // A thrown error in a timer is an uncaught exception.
    await new Promise(resolve => {
        const onUncaught = err => {
            eq(err.message, 'from a timer', 'a throwing timer reaches uncaughtException');
            process.removeListener('uncaughtException', onUncaught);
            resolve();
        };

        process.on('uncaughtException', onUncaught);
        setTimeout(() => {
            throw new Error('from a timer');
        }, 1);
    });

    // The point of unref: this would hold the process open for an hour.
    setTimeout(() => {}, 3600 * 1000).unref();
    setInterval(() => {}, 3600 * 1000).unref();
}

main().then(() => {
    console.log(fail === 0 ? 'TIMERS: all pass' : `TIMERS: ${fail} FAILURES`);
    process.exitCode = fail === 0 ? 0 : 1;
}, err => {
    console.log('TIMERS: threw ->', err && err.stack ? err.stack : err);
    process.exitCode = 1;
});
