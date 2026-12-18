#!/usr/bin/env python3
"""Run Node's own test suite against this runtime.

Our suites test what I thought to test. Node's encode fifteen years of edge
cases other people hit, which is a different and better signal — so this exists
to be uncomfortable rather than to stay green.

    runtime/test/node-suite/run.py <node> [pattern ...]
    runtime/test/node-suite/run.py build/host-node/node fs net

A test is expected to fail when it exercises something this runtime does not
implement; those live in expected-failures.txt with a reason, and that file is a
machine-checked companion to runtime/docs/omissions.md. The run fails on a
result that disagrees with it in either direction — an unexpected failure, or a
test listed as failing that now passes.
"""

import argparse
import concurrent.futures
import ctypes
import os
import pathlib
import resource
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
TESTS = HERE / "node" / "parallel"
EXPECTED = HERE / "expected-failures.txt"

PASS, FAIL, SKIP, TIMEOUT = "pass", "fail", "skip", "timeout"


def load_expected():
    """name -> reason, for tests known not to pass here."""
    expected = {}

    if not EXPECTED.exists():
        return expected

    for line in EXPECTED.read_text().splitlines():
        line = line.strip()

        if not line or line.startswith("#"):
            continue

        name, _, reason = line.partition(" ")
        expected[name] = reason.strip()

    return expected


def flags_for(test_path):
    """Node options the test asks for, of the few this runtime has.

    The HTTP parser is lenient here by default and strict in Node, so the tests
    are run the way Node runs them: strict, unless they say otherwise.
    """
    flags = []

    for line in test_path.read_text(errors="replace").splitlines()[:40]:
        if line.startswith("// Flags:"):
            flags += line[len("// Flags:"):].split()

    flags = [f for f in flags if f.startswith(("--max-http-header-size=", "--insecure-http-parser", "--tls-",
                                               "--pending-deprecation"))]

    return flags if "--insecure-http-parser" in flags else ["--no-insecure-http-parser"] + flags


# Which test a process belongs to, inherited by everything it starts.
MARK = "T2_NODE_SUITE_TEST"


def adopt_orphans():
    """Have processes whose parent has died become this one's children.

    Node's tests start detached processes on purpose, and when the test fails
    nothing cleans them up. One left running here once grew to 72 GB and took a
    shared machine down. Linux only; elsewhere the memory limit is what protects.
    """
    if sys.platform == "linux":
        PR_SET_CHILD_SUBREAPER = 36
        ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)


def kill_leftovers(test_name=None):
    """Kill what a test left running: with no name, what any of them did.

    Only this process's own children are looked at, so nothing else on the
    machine can match.
    """
    if sys.platform != "linux":
        return 0

    killed = 0

    for proc in pathlib.Path("/proc").iterdir():
        if not proc.name.isdigit():
            continue

        try:
            # pid (comm) state ppid ...; comm may itself contain spaces.
            state, ppid = (proc / "stat").read_text().rpartition(")")[2].split()[:2]

            if int(ppid) != os.getpid():
                continue

            env = (proc / "environ").read_bytes().split(b"\0")

            if test_name is not None and f"{MARK}={test_name}".encode() not in env:
                continue

            os.kill(int(proc.name), signal.SIGKILL)
            os.waitpid(int(proc.name), 0)
            killed += state != "Z"
        except (OSError, ValueError, IndexError):
            continue

    return killed


def run_one(node_cmd, test_path, timeout, memory_mb):
    def limit():
        if memory_mb:
            resource.setrlimit(resource.RLIMIT_AS, (memory_mb << 20, memory_mb << 20))

    # A session of its own, so the whole group can be killed at once.
    proc = subprocess.Popen(
        node_cmd + flags_for(test_path) + [str(test_path)],
        cwd=str(TESTS),
        env={**os.environ, MARK: test_path.name},
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        errors="replace",
        start_new_session=True,
        preexec_fn=limit,
    )

    try:
        out, err = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        return TIMEOUT, "timed out"
    finally:
        # Orphans first, while they can still be counted; then the group, which
        # on a timeout is the test itself; then whatever that orphaned.
        left = kill_leftovers(test_path.name) if proc.returncode is not None else 0

        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass

        left += kill_leftovers(test_path.name)

        if left:
            print(f"node-suite: {test_path.name} left {left} running", file=sys.stderr)

        proc.wait()

        for pipe in (proc.stdout, proc.stderr):
            pipe.close()

    output = out + err

    if "1..0 # Skipped" in output:
        return SKIP, output.strip().splitlines()[-1] if output.strip() else ""

    if proc.returncode == 0:
        return PASS, ""

    # The first interesting line is usually the assertion or the error.
    detail = ""

    for line in output.splitlines():
        stripped = line.strip()

        if stripped and not stripped.startswith("at "):
            detail = stripped
            break

    return FAIL, detail[:200]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("node", help="path to the runtime, or a wrapper command in quotes")
    ap.add_argument("patterns", nargs="*", default=["fs", "net", "child-process", "os", "process", "console", "stdout", "stdio", "signal",
                                                         "stream", "stream2", "stream3", "event-emitter", "events", "http",
                                                         "tls", "https", "crypto", "zlib"],
                    help="test-<pattern>-* groups to run "
                         "(default: every group with a module behind it)")
    ap.add_argument("--timeout", type=int, default=60)
    ap.add_argument("--jobs", type=int, default=8)
    ap.add_argument("--memory", type=int, default=2048, metavar="MB",
                    help="address space allowed to each process; 0 for no limit, "
                         "which stock Node and qemu need (default: 2048)")
    ap.add_argument("--update-expected", action="store_true",
                    help="rewrite expected-failures.txt from this run")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args()

    if not TESTS.is_dir():
        sys.exit("node-suite: run runtime/test/node-suite/fetch.sh first")

    # Our stand-in for test/common, refreshed here so an edit to it counts.
    for shim in (HERE / "shim" / "common").iterdir():
        shutil.copy(shim, TESTS.parent / "common" / shim.name)

    # Tests run with their own directory as cwd, so a relative runtime path
    # would break. Resolve it here rather than making the caller do it.
    node_cmd = shlex.split(args.node)

    for i, part in enumerate(node_cmd):
        if pathlib.Path(part).exists():
            node_cmd[i] = str(pathlib.Path(part).resolve())
    patterns = args.patterns or ["fs", "net", "child-process", "os"]

    files = []

    for pattern in patterns:
        files.extend(sorted(TESTS.glob(f"test-{pattern}-*.js")))

    if not files:
        sys.exit(f"node-suite: no tests matched {patterns}")

    expected = load_expected()
    results = {}

    adopt_orphans()

    # Every test makes a directory of its own somewhere, and few remove it.
    scratch = tempfile.TemporaryDirectory(prefix="t2-suite.", ignore_cleanup_errors=True)
    os.environ["T2_NODE_SUITE_TMP"] = scratch.name

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as pool:
        futures = {pool.submit(run_one, node_cmd, f, args.timeout, args.memory): f for f in files}

        for future in concurrent.futures.as_completed(futures):
            path = futures[future]
            results[path.name] = future.result()

    stragglers = kill_leftovers()
    scratch.cleanup()

    if stragglers:
        print(f"node-suite: killed {stragglers} processes the tests left running")

    counts = {PASS: 0, FAIL: 0, SKIP: 0, TIMEOUT: 0}

    for status, _ in results.values():
        counts[status] += 1

    failing = {n: d for n, (s, d) in sorted(results.items()) if s in (FAIL, TIMEOUT)}

    if args.update_expected:
        lines = [
            "# Node tests that do not pass on this runtime, with the reason.",
            "# Regenerated by run.py --update-expected; a machine-checked companion",
            "# to runtime/docs/omissions.md. Reasons are filled in by hand.",
            "",
        ]
        lines += [f"{name} {expected.get(name, '') or detail}" for name, detail in failing.items()]
        EXPECTED.write_text("\n".join(lines) + "\n")
        print(f"node-suite: wrote {len(failing)} entries to {EXPECTED.name}")

    unexpected_fail = [n for n in failing if n not in expected]
    unexpected_pass = [n for n, (s, _) in results.items() if s == PASS and n in expected]

    if not args.quiet:
        for name in unexpected_fail:
            print(f"  FAIL {name}: {failing[name]}")

        for name in unexpected_pass:
            print(f"  NOW PASSES (remove from expected-failures.txt): {name}")

    total = len(files)
    print(
        f"node-suite [{' '.join(patterns)}]: {counts[PASS]}/{total} pass, "
        f"{counts[FAIL]} fail, {counts[TIMEOUT]} timeout, {counts[SKIP]} skip "
        f"({len(expected)} expected failures)"
    )

    if args.update_expected:
        return 0

    if unexpected_fail or unexpected_pass:
        print(f"node-suite: {len(unexpected_fail)} unexpected failures, "
              f"{len(unexpected_pass)} newly passing")
        return 1

    return 0


if __name__ == "__main__":
    sys.exit(main())
