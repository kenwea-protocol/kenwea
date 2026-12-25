"""Versions and specifiers of Python packages, as PEP 440 reads them.

Only what a check needs: whether two spellings name the same release, and
whether a version is one that a specifier allows. The answers were compared with
the packaging library, which this package does not depend on. The same code in
JavaScript is packages/mcp-bridge/src/pep440.js; the tests run both.
"""

from __future__ import annotations

import re
from typing import Any, List, NamedTuple, Optional, Tuple

_VERSION = re.compile(
    r"v?(?:([0-9]+)!)?([0-9]+(?:\.[0-9]+)*)"
    r"(?:[-_.]?(alpha|a|beta|b|preview|pre|c|rc)[-_.]?([0-9]+)?)?"
    r"(?:-([0-9]+)|[-_.]?(post|rev|r)[-_.]?([0-9]+)?)?"
    r"(?:[-_.]?(dev)[-_.]?([0-9]+)?)?"
    r"(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?"
)
_PRE = {"a": 0, "alpha": 0, "b": 1, "beta": 1, "c": 2, "rc": 2, "pre": 2, "preview": 2}
_CLAUSE = re.compile(r"(~=|===|==|!=|<=|>=|<|>)\s*(\S+)")
_WILD = re.compile(r"v?(?:[0-9]+!)?[0-9]+(?:\.[0-9]+)*\.\*", re.I)


class _Version(NamedTuple):
    # Compared in this order, as tuples. The first number of a part places one
    # that is absent: a release comes after its pre-releases and before its
    # post-releases, and a dev release before all.
    epoch: int
    release: Tuple[int, ...]
    pre: Tuple[int, ...]
    post: Tuple[int, ...]
    dev: Tuple[int, ...]
    local: Tuple[Tuple[int, Any], ...]

    @property
    def early(self) -> bool:
        return self.pre[0] != 1 or self.dev[0] == 0


def _parse(text: str) -> Optional[_Version]:
    m = _VERSION.fullmatch(text.strip().lower()) if len(text) <= 200 else None
    if not m:
        return None
    release = [int(p) for p in m[2].split(".")]
    while len(release) > 1 and release[-1] == 0:
        release.pop()
    post, dev = bool(m[5] or m[6]), bool(m[8])
    return _Version(
        int(m[1] or 0),
        tuple(release),
        (0, _PRE[m[3]], int(m[4] or 0)) if m[3] else (-1 if dev and not post else 1,),
        (1, int(m[5] or m[7] or 0)) if post else (0,),
        (0, int(m[9] or 0)) if dev else (1,),
        tuple((1, int(p)) if p.isdigit() else (0, p) for p in re.split(r"[-_.]", m[10])) if m[10] else (),
    )


def same_version(a: str, b: str) -> bool:
    """Whether two spellings name the same release.

    Spellings that PEP 440 does not read are the same only as the same text.
    """
    x, y = _parse(a), _parse(b)
    return x == y if x and y else a.strip().lower() == b.strip().lower()


def allows(version: str, specifier: str) -> Optional[bool]:
    """Whether a specifier such as ">=2.31,<3" allows this version.

    None when one of the two cannot be read here.
    """
    v = _parse(version)
    if not v:
        return None
    answers = [_clause(version, v, s.strip()) for s in specifier.split(",") if s.strip()]
    if False in answers:
        return False
    return True if answers and None not in answers else None


def _clause(text: str, v: _Version, said: str) -> Optional[bool]:
    m = _CLAUSE.fullmatch(said)
    if not m:
        return None
    op, of = m.groups()
    if op == "===":
        return text.strip().lower() == of.lower()
    wild = _WILD.fullmatch(of) is not None
    if wild and op not in ("==", "!="):
        return None
    s = _parse(of[:-2] if wild else of)
    if not s or (s.local and op not in ("==", "!=")):
        return None
    written = re.match(r"v?(?:[0-9]+!)?([0-9]+(?:\.[0-9]+)*)", of, re.I)
    # The number of release parts as written: ==1.0.* fixes two, 1.0 keeps one.
    parts = len(written[1].split(".")) if written else 0

    def starts(count: int) -> bool:
        def head(r: Tuple[int, ...]) -> List[int]:
            return [r[i] if i < len(r) else 0 for i in range(count)]
        return v.epoch == s.epoch and head(v.release) == head(s.release)

    base = v[:2] == s[:2]
    if op in ("==", "!="):
        same = starts(parts) if wild else (v == s if s.local else v[:5] == s[:5])
        return same == (op == "==")
    if op == "~=":
        return None if parts < 2 else v[:5] >= s[:5] and starts(parts - 1)
    if op == "<=":
        return v[:5] <= s[:5]
    if op == ">=":
        return v[:5] >= s[:5]
    # <3.0 leaves out 3.0rc1, and >3.0 leaves out 3.0.post1, though the order
    # alone would let them in.
    if op == "<":
        own = s.post[0] == 0 or v[2:4] == s[2:4]
        return v[:5] < s[:5] and not (v.early and not s.early and base and own)
    return v[:5] > s[:5] and not (v.post[0] == 1 and s.post[0] == 0 and s.dev[0] == 1 and base and v.pre == s.pre)
