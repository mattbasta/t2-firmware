#!/bin/sh
# The tessel library's nodeunit suite (node/test/unit) as one small tarball that
# runs on the board. Needs `npm install` in node/. Usage: bundle.sh out.tgz
#   on the board: tar -xzf out.tgz && cd nu && node run.js
set -e
here=$(cd "$(dirname "$0")" && pwd); lib=$here/../../../node; out=$1
[ -n "$out" ] || { echo "usage: $0 out.tgz" >&2; exit 2; }
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
nu=$work/nu; mkdir -p "$nu/test/unit" "$nu/node_modules/sinon" "$nu/node_modules/nodeunit"
cp "$lib/tessel.js" "$lib/tessel-export.js" "$lib/package.json" "$here/run.js" "$here/guard.js" "$nu"
cp "$lib"/test/unit/*.js "$nu/test/unit"
cp "$lib/node_modules/sinon/pkg/sinon.js" "$nu/node_modules/sinon/index.js"
cp -r "$lib/node_modules/nodeunit/lib" "$lib/node_modules/nodeunit/deps" "$lib/node_modules/nodeunit/index.js" "$lib/node_modules/nodeunit/package.json" "$nu/node_modules/nodeunit"
# nodeunit loads these for helpers this suite does not use. `http` is Phase 3,
# and there is no `vm`.
sed "s/require('http')/{}/; s/require('vm').Script/null/" "$lib/node_modules/nodeunit/lib/utils.js" > "$nu/node_modules/nodeunit/lib/utils.js"
COPYFILE_DISABLE=1 tar -czf "$out" -C "$work" nu
