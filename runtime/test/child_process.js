// node:child_process.
//
// Differential: every assertion must hold on stock Node as well. Uses only sh,
// cat and echo, so the same file runs on the board's busybox.
//
//   runtime/test/run.sh <node>              # this runtime
//   node runtime/test/child_process.js      # the reference

'use strict';

const cp = require('child_process');
const util = require('util');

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

        return undefined;
    } catch (err) {
        eq(err.code, code, label);

        return err;
    }
};

const once = (emitter, event) => new Promise(resolve => emitter.once(event, (...args) => resolve(args)));

// --- the synchronous family: what the Tessel's reset path is made of ------------

eq(cp.execSync('echo hello').toString(), 'hello\n', 'execSync returns stdout');
eq(Buffer.isBuffer(cp.execSync('echo x')), true, 'as a Buffer by default');
eq(cp.execSync('echo text', { encoding: 'utf8' }), 'text\n', 'or a string with an encoding');
eq(cp.execSync('cat', { input: 'fed in' }).toString(), 'fed in', 'execSync feeds input to stdin');
eq(cp.execSync('echo $T2_VAR', { env: { ...process.env, T2_VAR: 'from env' } }).toString(), 'from env\n',
    'execSync passes env');
eq(cp.execSync('pwd', { cwd: '/tmp' }).toString().trim().endsWith('tmp'), true, 'execSync honors cwd');

// Shell syntax works, which is the point of exec: tessel-export.js writes to
// sysfs with `echo "0" > /sys/class/gpio/...`.
eq(cp.execSync('echo a; echo b | cat; true && echo c').toString(), 'a\nb\nc\n', 'the command runs in a shell');

const failed = throwsCode(() => cp.execSync('echo out; echo err 1>&2; exit 3', { stdio: 'pipe' }), undefined,
    'a failing execSync throws');

eq(failed.status, 3, 'with the exit status');
eq(failed.signal, null, 'no signal');
eq(failed.stdout.toString(), 'out\n', 'the stdout it produced');
eq(failed.stderr.toString(), 'err\n', 'and the stderr');
eq(failed.message.startsWith('Command failed: echo out; echo err 1>&2; exit 3'), true, 'and a message naming the command');

const missing = throwsCode(() => cp.execFileSync('t2-no-such-command'), 'ENOENT', 'execFileSync on a missing command');

eq(missing.syscall, 'spawnSync t2-no-such-command', 'names the syscall and the file');
eq(missing.path, 't2-no-such-command', 'and carries the path');

const started = Date.now();
const slow = throwsCode(() => cp.execSync('sleep 5', { timeout: 100, stdio: 'pipe' }), 'ETIMEDOUT', 'execSync times out');

eq(slow.signal, 'SIGTERM', 'having killed the child');
eq(Date.now() - started < 3000, true, `without waiting for its descendants (${Date.now() - started} ms)`);

const sync = cp.spawnSync('sh', ['-c', 'cat; echo e 1>&2; exit 5'], { input: 'in' });

eq(sync.status, 5, 'spawnSync status');
eq(sync.signal, null, 'spawnSync signal');
eq(sync.stdout.toString(), 'in', 'spawnSync stdout');
eq(sync.stderr.toString(), 'e\n', 'spawnSync stderr');
eq(sync.output.length, 3, 'spawnSync output has three entries');
eq(sync.output[0], null, 'the first of which is null');
eq(typeof sync.pid, 'number', 'spawnSync pid');

const noSuch = cp.spawnSync('t2-no-such-command');

eq(noSuch.error.code, 'ENOENT', 'spawnSync reports a failed spawn as .error');
eq(noSuch.status, null, 'with a null status');
eq(noSuch.stdout, undefined, 'and no output');
eq(noSuch.output, null, 'at all');

eq(cp.spawnSync('sh', ['-c', 'kill -9 $$']).signal, 'SIGKILL', 'spawnSync reports a fatal signal by name');
eq(cp.spawnSync('echo', ['quiet'], { stdio: 'ignore' }).stdout, null, "stdio: 'ignore' captures nothing");
eq(cp.spawnSync('sh', ['-c', 'echo big; echo bigger'], { maxBuffer: 3 }).error.code, 'ENOBUFS', 'spawnSync enforces maxBuffer');

// --- validation -------------------------------------------------------------------

throwsCode(() => cp.spawn(), 'ERR_INVALID_ARG_TYPE', 'spawn needs a file');
throwsCode(() => cp.spawn(''), 'ERR_INVALID_ARG_VALUE', 'that is not empty');
throwsCode(() => cp.spawn('echo', 'not-an-array'), 'ERR_INVALID_ARG_TYPE', 'args must be an array');
throwsCode(() => cp.spawn('echo', [], null), 'ERR_INVALID_ARG_TYPE', 'options must not be null');
throwsCode(() => cp.spawn('echo', [], { cwd: 5 }), 'ERR_INVALID_ARG_TYPE', 'cwd must be a string');
throwsCode(() => cp.spawn('echo', [], { timeout: 'soon' }), 'ERR_INVALID_ARG_TYPE', 'timeout must be a number');
throwsCode(() => cp.spawn('echo', [], { killSignal: 'SIGNOPE' }), 'ERR_UNKNOWN_SIGNAL', 'killSignal must be a signal');
throwsCode(() => cp.exec(5), 'ERR_INVALID_ARG_TYPE', 'exec needs a string');
throwsCode(() => cp.spawn('echo', ['a\u0000b']), 'ERR_INVALID_ARG_VALUE', 'arguments may not contain NUL');

async function main() {
    // --- spawn -------------------------------------------------------------------
    const child = cp.spawn('sh', ['-c', 'echo out; echo err 1>&2; exit 3']);
    const events = [];
    let out = '';
    let err = '';

    eq(typeof child.pid, 'number', 'spawn gives a pid at once');
    eq(child.spawnfile, 'sh', 'spawnfile');
    eq(child.spawnargs.join(' '), 'sh -c echo out; echo err 1>&2; exit 3', 'spawnargs');
    eq(child.exitCode, null, 'exitCode is null while running');
    eq(child.stdio.length, 3, 'three stdio streams');
    eq(child.stdio[1], child.stdout, 'stdio[1] is stdout');

    child.on('spawn', () => events.push('spawn'));
    child.on('exit', (code, signal) => events.push(`exit(${code},${signal})`));
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });

    const [code, signal] = await once(child, 'close');

    eq(code, 3, "'close' carries the exit code");
    eq(signal, null, 'and a null signal');
    eq(events.join(), 'spawn,exit(3,null)', "'spawn' then 'exit' come first");
    eq(out, 'out\n', 'stdout arrives');
    eq(err, 'err\n', 'stderr arrives');
    eq(child.exitCode, 3, 'exitCode is set afterwards');

    // stdin is a writable stream
    const cat = cp.spawn('cat');
    let echoed = '';

    cat.stdout.setEncoding('utf8');
    cat.stdout.on('data', chunk => { echoed += chunk; });
    cat.stdin.write('one ');
    cat.stdin.end('two');
    eq((await once(cat, 'close'))[0], 0, 'cat exits cleanly when its stdin ends');
    eq(echoed, 'one two', 'what went in came out');

    // 'close' still arrives when nobody reads the output
    const unread = cp.spawn('sh', ['-c', 'echo nobody is listening']);

    eq((await once(unread, 'close'))[0], 0, "'close' arrives even if stdout is never read");

    // a spawn that cannot start: 'error', then 'close' with the errno
    const ghost = cp.spawn('t2-no-such-command', ['a', 'b']);
    const ghostEvents = [];

    eq(ghost.pid, undefined, 'a failed spawn has no pid');
    eq(typeof ghost.stdin.write, 'function', 'but still has its streams');
    ghost.on('error', e => ghostEvents.push(`error:${e.code}:${e.syscall}:${e.path}:${e.spawnargs.join('+')}`));
    ghost.on('exit', () => ghostEvents.push('exit'));

    const [ghostCode] = await once(ghost, 'close');

    eq(ghostEvents.join(), 'error:ENOENT:spawn t2-no-such-command:t2-no-such-command:a+b',
        "a failed spawn emits 'error' and no 'exit'");
    eq(ghostCode < 0, true, "and 'close' with the negative errno");

    // kill
    const sleeper = cp.spawn('sleep', ['30']);

    eq(sleeper.killed, false, 'killed starts false');
    eq(sleeper.kill(), true, 'kill() returns true');
    eq(sleeper.killed, true, 'and sets killed');

    const [killCode, killSignal] = await once(sleeper, 'close');

    eq(killCode, null, 'a killed child has no exit code');
    eq(killSignal, 'SIGTERM', 'and reports its signal');
    eq(sleeper.signalCode, 'SIGTERM', 'signalCode');
    eq(sleeper.kill(), false, 'killing it again returns false');
    throwsCode(() => sleeper.kill('SIGNOPE'), 'ERR_UNKNOWN_SIGNAL', 'an unknown signal throws');

    // options: env, cwd, shell, stdio, timeout
    const shelled = cp.spawn('echo $T2_VAR && pwd', {
        shell: true, cwd: '/tmp', env: { ...process.env, T2_VAR: 'shelled' }
    });
    let shellOut = '';

    shelled.stdout.on('data', chunk => { shellOut += chunk; });
    await once(shelled, 'close');
    eq(shellOut.split('\n')[0], 'shelled', 'shell: true runs the string through sh, with env');
    eq(shellOut.trim().endsWith('tmp'), true, 'and cwd');

    const ignored = cp.spawn('echo', ['x'], { stdio: 'ignore' });

    eq(ignored.stdout, null, "stdio: 'ignore' gives no streams");
    await once(ignored, 'close');

    const timed = cp.spawn('sleep', ['30'], { timeout: 50 });

    eq((await once(timed, 'close'))[1], 'SIGTERM', 'spawn honors timeout');

    // one child's output as another's input
    const producer = cp.spawn('echo', ['piped along']);
    const consumer = cp.spawn('cat');
    let piped = '';

    consumer.stdout.on('data', chunk => { piped += chunk; });
    producer.stdout.pipe(consumer.stdin);
    await once(consumer, 'close');
    eq(piped, 'piped along\n', 'child.stdout pipes into another child.stdin');

    // --- exec and execFile ------------------------------------------------------------
    const execResult = await new Promise(resolve => cp.exec('echo to stdout; echo to stderr 1>&2',
        (e, stdout, stderr) => resolve({ e, stdout, stderr })));

    eq(execResult.e, null, 'exec succeeds with a null error');
    eq(execResult.stdout, 'to stdout\n', 'exec stdout is a string');
    eq(execResult.stderr, 'to stderr\n', 'exec stderr is a string');

    const execFailure = await new Promise(resolve => cp.exec('echo partial; exit 2', (e, stdout) => resolve({ e, stdout })));

    eq(execFailure.e.code, 2, 'a failing exec reports the exit code as err.code');
    eq(execFailure.e.killed, false, 'killed false');
    eq(execFailure.e.cmd, 'echo partial; exit 2', 'err.cmd');
    eq(execFailure.stdout, 'partial\n', 'and still delivers what was written');

    const asBuffer = await new Promise(resolve => cp.exec('echo raw', { encoding: 'buffer' }, (e, stdout) => resolve(stdout)));

    eq(Buffer.isBuffer(asBuffer), true, "encoding: 'buffer' gives Buffers");

    const tooMuch = await new Promise(resolve => cp.exec('echo 0123456789', { maxBuffer: 4 }, (e, stdout) => resolve({ e, stdout })));

    eq(tooMuch.e.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', 'exec enforces maxBuffer');
    eq(tooMuch.stdout, '0123', 'keeping what fit');

    const fileResult = await new Promise(resolve => cp.execFile('echo', ['$HOME', 'literally'], (e, stdout) => resolve(stdout)));

    eq(fileResult, '$HOME literally\n', 'execFile does not go through a shell');

    const fileMissing = await new Promise(resolve => cp.execFile('t2-no-such-command', e => resolve(e)));

    eq(fileMissing.code, 'ENOENT', 'execFile on a missing command reports ENOENT');

    const promised = await util.promisify(cp.exec)('echo promised');

    eq(promised.stdout, 'promised\n', 'promisify(exec) resolves to { stdout, stderr }');
    eq(promised.stderr, '', 'with both fields');

    let rejected;

    try {
        await util.promisify(cp.exec)('echo before; exit 9');
    } catch (e) {
        rejected = e;
    }

    eq(rejected.code, 9, 'promisify(exec) rejects with the code');
    eq(rejected.stdout, 'before\n', 'and the output on the error');

    // A sync call in the middle of async work does not disturb it.
    const background = cp.spawn('sh', ['-c', 'sleep 0.2; echo late']);
    let late = '';

    background.stdout.on('data', chunk => { late += chunk; });
    eq(cp.execSync('echo meanwhile').toString(), 'meanwhile\n', 'execSync works while another child is running');
    await once(background, 'close');
    eq(late, 'late\n', 'and the asynchronous child is unaffected');

    // process.kill
    const target = cp.spawn('sleep', ['30']);

    eq(process.kill(target.pid, 0), true, 'process.kill(pid, 0) probes a live process');
    process.kill(target.pid, 'SIGKILL');
    eq((await once(target, 'close'))[1], 'SIGKILL', 'process.kill delivers a signal');
    throwsCode(() => process.kill(target.pid, 0), 'ESRCH', 'and a dead pid is ESRCH');
}

// --- signals ----------------------------------------------------------------------
//
// Here rather than in the process suite because they need process.kill and a
// child to be tested honestly.
async function signals() {
    const os = require('os');
    const USR2 = os.constants.signals.SIGUSR2;

    // A listener replaces the default action, and hears the name and number.
    const heard = [];
    const onUsr2 = (name, number) => heard.push(`${name}:${number}`);

    process.on('SIGUSR2', onUsr2);
    eq(process.listenerCount('SIGUSR2'), 1, 'a signal listener is registered');
    process.kill(process.pid, 'SIGUSR2');
    await new Promise(resolve => setTimeout(resolve, 50));
    eq(heard.join(), `SIGUSR2:${USR2}`, 'the listener receives the signal name and number');

    process.kill(process.pid, 'SIGUSR2');
    process.kill(process.pid, 'SIGUSR2');
    await new Promise(resolve => setTimeout(resolve, 50));
    eq(heard.length >= 2, true, 'and keeps receiving it');
    process.removeListener('SIGUSR2', onUsr2);
    eq(process.listenerCount('SIGUSR2'), 0, 'until it is removed');

    // once() fires once, and can be removed by the function that was passed.
    let onceCount = 0;
    const keepAlive = () => {};

    process.on('SIGUSR2', keepAlive); // so the second signal is still caught
    process.once('SIGUSR2', () => onceCount++);
    process.kill(process.pid, 'SIGUSR2');
    await new Promise(resolve => setTimeout(resolve, 50));
    process.kill(process.pid, 'SIGUSR2');
    await new Promise(resolve => setTimeout(resolve, 50));
    eq(onceCount, 1, 'once() hears a signal once');

    const never = () => {};

    process.once('SIGUSR2', never);
    process.removeListener('SIGUSR2', never);
    eq(process.listenerCount('SIGUSR2'), 1, 'a once() listener is removable by its original function');
    process.removeListener('SIGUSR2', keepAlive);

    // Signals that cannot be caught say so.
    throwsCode(() => process.on('SIGKILL', () => {}), 'EINVAL', 'SIGKILL cannot be listened for');
    eq(process.listenerCount('SIGKILL'), 0, 'and the listener is not left registered');

    // The reason any of this matters: a child that shuts down gracefully.
    const graceful = cp.spawn(process.execPath, ['-e', `
        process.on('SIGTERM', () => { console.log('cleaning up'); process.exit(0); });
        console.log('ready');
        setInterval(() => {}, 1000);
    `]);
    let said = '';

    graceful.stdout.setEncoding('utf8');
    await new Promise(resolve => graceful.stdout.on('data', chunk => {
        said += chunk;

        if (said.includes('ready')) {
            resolve();
        }
    }));
    graceful.kill('SIGTERM');

    const [gracefulCode, gracefulSignal] = await once(graceful, 'close');

    eq(gracefulCode, 0, 'a child with a SIGTERM handler exits with the code it chose');
    eq(gracefulSignal, null, 'rather than dying of the signal');
    eq(said.includes('cleaning up'), true, 'having run its handler');

    // And one without a handler still dies of it.
    const abrupt = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); console.log("ready")']);

    await once(abrupt.stdout, 'data');
    abrupt.kill('SIGTERM');
    eq((await once(abrupt, 'close'))[1], 'SIGTERM', 'a child with no handler is terminated by the signal');

    // A listener must not hold the process open: this one is never removed, and
    // the suite still has to exit.
    process.on('SIGUSR1', () => {});
}

// The shell is what exec() stops. What the shell was running carries on, still
// holding the pipes, and the callback must not wait for it.
async function givingUp() {
    const started = Date.now();
    const orphaning = 'echo started; sleep 4; echo finished';
    const run = options => new Promise(resolve => {
        const child = cp.exec(orphaning, options, (err, stdout) => resolve({ err, stdout, took: Date.now() - started }));

        options.started?.(child);
    });

    const controller = new AbortController();
    const [timedOut, tooMuch, aborted] = await Promise.all([
        run({ timeout: 500 }),
        run({ maxBuffer: 3 }),
        run({
            signal: controller.signal,
            started: child => child.stdout.once('data', () => controller.abort())
        })
    ]);

    eq(timedOut.took < 3500, true, 'exec gives up when the timeout does, not when the orphan does');
    eq(timedOut.err.killed, true, 'and says it killed it');
    eq(timedOut.err.signal, 'SIGTERM', 'and how');
    eq(timedOut.stdout.includes('finished'), false, 'without what came later');
    eq(tooMuch.took < 3500, true, 'so does going over maxBuffer');
    eq(tooMuch.err.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', 'which has its own code');
    eq(aborted.took < 3500, true, 'and aborting');
    eq(aborted.err.name, 'AbortError', 'which has its own name');
}

// A program started with its standard descriptors closed. Without care the next
// thing it opens is number 1, and console.log() writes into it.
async function closedDescriptors() {
    const script = `
        const fs = require('fs');
        const opened = fs.openSync(process.argv[1], 'w');

        console.log('for stdout');
        console.error('for stderr');
        // /dev/null, or whatever the shell left open. Not the event loop's own.
        const ours = [0, 1, 2].every(fd => {
            const stat = fs.fstatSync(fd);

            return stat.isCharacterDevice() || stat.isFIFO() || stat.isSocket();
        });

        fs.writeSync(opened, 'for the file ' + ours);
    `;
    const file = require('path').join(require('os').tmpdir(), `t2-closed-${process.pid}`);

    const ways = ['1>&-', '2>&-'];

    // Started through binfmt_misc, qemu is handed this binary as an open file,
    // and with nothing else open that is number 0.
    if (process.env.T2_TEST_EMULATED !== '1') {
        ways.push('0<&- 1>&- 2>&-');
    }

    for (const closed of ways) {
        const child = cp.spawn('/bin/sh', ['-c', `"$0" -e "$1" "$2" ${closed}`, process.execPath, script, file]);

        eq((await once(child, 'close'))[0], 0, `runs with ${closed}`);
        eq(require('fs').readFileSync(file, 'utf8'), 'for the file true', `and a file is only what was written to it, with ${closed}`);
    }

    require('fs').unlinkSync(file);
}

main().then(givingUp).then(closedDescriptors).then(signals).then(() => {
    console.log(fail === 0 ? 'CHILD_PROCESS: all pass' : `CHILD_PROCESS: ${fail} FAILURES`);
    process.exitCode = fail === 0 ? 0 : 1;
}, err => {
    console.log('CHILD_PROCESS: threw ->', err && err.stack ? err.stack : err);
    process.exitCode = 1;
});
