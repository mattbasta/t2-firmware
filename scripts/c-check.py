#!/usr/bin/env python3
"""Check our C against the rules in runtime/docs/c-rules.md that can be read off
the page. The rest are checked by running it: runtime/scripts/build-sanitized.sh.

    scripts/c-check.py [file ...]      default: runtime/src/*.c
"""

import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / "runtime" / "src"

# (pattern, what to do instead, files where it is the implementation)
RULES = [
    (r"\bJS_(To|Free)CString(Len)?\d?\s*\(", "rule 1: use T2_CSTRING, or a struct with a T2_CLEANUP",
     {"process.c": 4, "natives.c": 1}),
    (r"\bJS_(Call|Invoke)\s*\(", "rule 4: use t2_call",
     {"own.c": 1, "http.c": 1}),
    (r"\bJS_GetUint8Array\s*\(", "rule 5: use t2_bytes, whose length can be believed",
     {"own.c": 1}),
    (r"\b(js_)?(malloc|mallocz|realloc)(_rt)?\s*\([^;]*[\w)\]]\s+\*\s+[\w(]", "rule 6: use T2_ARRAY or t2_alloc_array", {}),
    (r"\b(strcpy|strcat|sprintf|vsprintf|gets|alloca|strncpy|strncat)\s*\(", "rule 7: use snprintf, or carry the length", {}),
]


def strip(text):
    """Blank out comments and strings, keeping every line where it was."""
    blank = lambda m: re.sub(r"[^\n]", " ", m.group(0))

    return re.sub(r'/\*.*?\*/|//[^\n]*|"(?:\\.|[^"\\\n])*"', blank, text, flags=re.S)


def check(path):
    code = strip(path.read_text())
    problems = []

    for pattern, advice, allowed in RULES:
        found = list(re.finditer(pattern, code))

        # The places that implement a rule are counted, so that one more of them
        # is noticed.
        if len(found) <= allowed.get(path.name, 0):
            continue

        for m in found:
            line = code.count("\n", 0, m.start()) + 1
            problems.append(f"{path.relative_to(ROOT)}:{line}: {m.group(0).split('(')[0].strip()} — {advice}")

    return problems


def main():
    files = [pathlib.Path(a).resolve() for a in sys.argv[1:]] or sorted(SRC.glob("*.c"))
    problems = [p for f in files for p in check(f)]

    print("\n".join(problems) or f"c-check: {len(files)} files follow the rules")

    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
