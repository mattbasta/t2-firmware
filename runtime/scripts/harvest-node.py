#!/usr/bin/env python3
"""Harvest files from Node's own lib/ into runtime/js/node/.

The streams, events and http modules are Node's, not lookalikes
(runtime/DEPENDENCIES.md, tier 2). Core modules here are handed `primordials`
and `internalBinding` and may require `internal/*`, exactly as Node's are, so
most of these files need no edits at all — and where one does, the edit is a
decision somebody should be able to see. This keeps that true:

    harvest-node.py <node-source>            what differs from upstream, per file
    harvest-node.py <node-source> --diff     the differences themselves
    harvest-node.py <node-source> --add X.js bring in lib/X.js, with its header

It never overwrites a file that is already here. Re-harvesting is a fresh
audit, not a copy: fetch the new release, read --diff, and port by hand.

<node-source> is an unpacked release tarball; the pinned version and checksum
are in runtime/test/node-suite/fetch.sh, because the tests and the code they
test should come from the same place.
"""

import datetime
import difflib
import pathlib
import re
import sys

DEST = pathlib.Path(__file__).resolve().parent.parent / "js" / "node"
MARK = "// Provenance: Node.js "
END = "// After harvest this is first-party code (runtime/DEPENDENCIES.md, tier 2).\n\n"


def node_version(src):
    text = (src / "src" / "node_version.h")

    if text.exists():
        body = text.read_text()
        return "v" + ".".join(re.search(rf"#define NODE_{p}_VERSION (\d+)", body).group(1)
                              for p in ("MAJOR", "MINOR", "PATCH"))

    return src.name.replace("node-", "")


def header(version, rel):
    return (
        f"{MARK}{version} (lib/{rel})\n"
        f"//   https://github.com/nodejs/node @ {version}\n"
        "//   License: MIT (Joyent, Inc. and other Node contributors).\n"
        f"//   Harvested {datetime.date.today().isoformat()}.\n"
        "//   Local modifications: none.\n"
        "//\n" + END
    )


def main():
    args = sys.argv[1:]

    if not args:
        sys.exit(__doc__)

    src = pathlib.Path(args[0])
    version = node_version(src)

    if "--add" in args:
        for rel in args[args.index("--add") + 1:]:
            dest = DEST / rel

            if dest.exists():
                sys.exit(f"harvest-node: {dest} exists; port the changes by hand")

            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(header(version, rel) + (src / "lib" / rel).read_text())
            print(f"added {rel}")

        return

    for path in sorted(DEST.rglob("*.js")):
        text = path.read_text()

        if not text.startswith(MARK) or END not in text:
            continue

        rel = re.match(re.escape(MARK) + r"\S+ \(lib/(.*?)\)", text).group(1)
        head, body = text.split(END, 1)
        upstream = (src / "lib" / rel).read_text()
        diff = list(difflib.unified_diff(upstream.splitlines(True), body.splitlines(True),
                                         f"node/lib/{rel}", f"js/node/{rel}", n=2))
        changed = sum(1 for line in diff if line[:1] in "+-" and line[:3] not in ("+++", "---"))
        claims_none = "Local modifications: none." in head

        print(f"{rel}: " + (f"{changed} changed lines" if changed else "verbatim")
              + ("  <- header says none" if changed and claims_none else "")
              + ("  <- header claims modifications" if not changed and not claims_none else ""))

        if "--diff" in args:
            sys.stdout.writelines(diff)


if __name__ == "__main__":
    main()
