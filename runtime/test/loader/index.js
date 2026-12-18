// CommonJS loader conformance.
//
// Runs from inside its own fixture tree on purpose: bare specifiers resolve
// against the directory of the module doing the require, so the node_modules
// walk can only be exercised from a module that actually lives here.

let fail = 0;
const eq = (actual, expected, label) => {
    if (String(actual) !== String(expected)) {
        fail++;
        console.log('FAIL', label, '->', actual, '!=', expected);
    }
};

// paths
eq(require('./lib/a'), 'a', 'relative, extensionless');
eq(require('./lib/a.js'), 'a', 'relative, explicit .js');
eq(require('./lib/b.json').v, 2, 'json');
eq(require('./lib/dirmain'), 'dirmain', 'directory package.json main');
eq(require('./lib/dirindex'), 'dirindex', 'directory index.js');

// node_modules
eq(require('plain'), 'plain', 'node_modules index');
eq(require('withmain'), 'withmain', 'node_modules package.json main');
eq(require('@scope/pkg'), 'scoped', 'scoped package');
eq(require('./sub/uses'), 'inner', 'node_modules walk from a subdirectory');

// exports maps
eq(require('exp'), 'exp-main', 'exports "."');
eq(require('exp/sub'), 'exp-sub', 'exports subpath');
eq(require('exp/glob/x'), 'exp-glob', 'exports pattern');
eq(require('cond'), 'cond-require', 'exports: require condition beats default');

try {
    require('exp/hidden');
    fail++;
    console.log('FAIL exports gate let an unexported file through');
} catch (err) {
    eq(err.code, 'MODULE_NOT_FOUND', 'exports gate blocks an unexported file');
}

// cycles — one.js requires two.js midway through its own evaluation
eq(require('./cyc/one').done, true, 'circular dependency completes');
eq(require('./cyc/two').sawPartial, true, 'circular dependency sees partial exports');

// cache
eq(require('./lib/a') === require('./lib/a'), true, 'cache returns the same exports');
eq(typeof require.cache[require.resolve('./lib/a')], 'object', 'require.cache keyed by resolved path');
eq(require.resolve('./lib/a').endsWith('/lib/a.js'), true, 'require.resolve');

// module metadata
eq(__filename.endsWith('/loader/index.js'), true, '__filename');
eq(__dirname.endsWith('/loader'), true, '__dirname');
eq(module.id, '.', 'main module id is "."');
eq(require.main === module, true, 'require.main');
eq(process.mainModule === module, true, 'process.mainModule is set before the main module runs');

// core modules
eq(typeof require('path').join, 'function', 'core: path');
eq(typeof require('node:path').join, 'function', 'core: node: prefix');
eq(require('buffer').Buffer === Buffer, true, 'core: buffer');

// A core module that is named but not yet built must say so, distinguishably
// from one that does not exist. Track this to whatever is still pending.
try {
    require('dgram');
    fail++;
    console.log('FAIL unimplemented core module did not throw');
} catch (err) {
    eq(err.code, 'ERR_MODULE_NOT_IMPLEMENTED', 'unimplemented core module is distinguishable');
}

eq(typeof require('fs').readFileSync, 'function', 'core: fs');
eq(typeof require('net').createConnection, 'function', 'core: net');
eq(typeof require('tls').connect, 'function', 'core: tls');
eq(typeof require('https').request, 'function', 'core: https');
eq(typeof require('zlib').gzipSync, 'function', 'core: zlib');
eq(typeof require('child_process').spawn, 'function', 'core: child_process');
eq(typeof require('os').hostname, 'function', 'core: os');
eq(typeof require('dns').lookup, 'function', 'core: dns');
eq(typeof require('tty').isatty, 'function', 'core: tty');

try {
    require('./nope');
    fail++;
    console.log('FAIL missing relative module did not throw');
} catch (err) {
    eq(err.code, 'MODULE_NOT_FOUND', 'missing relative module');
}

// --- files in node_modules, and the global folders ---------------------------
//
// A module can be a bare file, node_modules/foo.js, with no package directory.
// And after the node_modules walk Node searches its global folders: $NODE_PATH,
// two in $HOME, and $PREFIX/lib/node — which is where the Tessel's own library
// is installed, so require('tessel') on the board is this code path.
eq(require('plainfile'), 'a plain file in node_modules', 'a bare file in node_modules resolves');

const { execFileSync } = require('child_process');
const withGlobals = code => execFileSync(process.execPath, ['-p', code], {
    env: { ...process.env, NODE_PATH: `/nonexistent:${__dirname}/global` },
    encoding: 'utf8'
}).trim();

eq(withGlobals("require('gfile')"), 'global file', 'NODE_PATH resolves a file');
eq(withGlobals("require('gpkg')"), 'global package', 'NODE_PATH resolves a package directory');
eq(withGlobals("require('module').globalPaths.includes(process.env.NODE_PATH.split(':')[1])"), 'true',
    'Module.globalPaths lists NODE_PATH');
eq(require('module').globalPaths.some(p => p.endsWith('/lib/node')), true, 'and $PREFIX/lib/node');

console.log(fail === 0 ? 'LOADER: all pass' : `LOADER: ${fail} FAILURES`);
process.exitCode = fail === 0 ? 0 : 1;
