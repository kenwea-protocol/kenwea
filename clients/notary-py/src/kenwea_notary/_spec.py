"""Reading a package name, and what the notary says it resolved it to.

The forms and the rules follow packages/mcp-bridge/src/spec.js, with one
difference: here a name without a prefix is a PyPI project.
"""

from __future__ import annotations

import re
from dataclasses import dataclass


class UsageError(ValueError):
    """The package name or a gate is not one this tool reads. Nothing was sent."""


@dataclass(frozen=True)
class Spec:
    ecosystem: str  # "PyPI" or "npm"
    name: str
    version: str  # an exact version, a tag (npm), a range or a specifier, or ""
    open: bool  # True when Kenwea picks the version, from a range or a specifier


_PYPI = re.compile(
    r"([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?) *"
    r"(?:@ *(v?[0-9][A-Za-z0-9.!+_-]*)|((?:[~=!<>]=|===|<|>)[A-Za-z0-9.!+_*,~=<> -]+))?"
)
_PYPI_PIN = re.compile(r"===? *([A-Za-z0-9.!+_-]+)")
_NPM_NAME = re.compile(r"(?:@[A-Za-z0-9~-][A-Za-z0-9._~-]*/)?[A-Za-z0-9~-][A-Za-z0-9._~-]*")
_NPM_VERSION = re.compile(r"[A-Za-z0-9.+_^~<>=*| -]+")
EXACT_NPM = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?")
# What npm reads as a range and not as a tag: operators, or a partial version.
_NPM_RANGE = re.compile(r".*[\^~<>=*| ].*|v?[0-9]+(\.([0-9]+|[xX])){0,2}|[xX]")


def parse_spec(text: str) -> Spec:
    s = text.strip()
    if not s:
        raise UsageError("no package was named")
    if "://" in s:
        raise UsageError(f'"{s}" is an address; this command takes a package name (npx kenwea-notary reads addresses)')
    prefix = re.match(r"([A-Za-z][A-Za-z0-9+.-]*):", s)
    kind = prefix.group(1) if prefix else "pypi"
    rest = s[prefix.end():].strip() if prefix else s
    if kind == "npm":
        return _npm(s, rest)
    if kind != "pypi":
        raise UsageError(f"{kind}: is not a prefix this command reads; use npm: for npm, and pypi: or no prefix for PyPI")
    if rest.startswith("@"):
        raise UsageError(f'"{s}" looks like an npm name, and names without a prefix are PyPI projects here; write npm:{rest}')
    if ";" in rest:
        raise UsageError(f'"{s}" carries an environment marker (after the ;), which the notary does not read')
    if "[" in rest:
        raise UsageError(
            f'"{s}" asks for extras, which the notary does not install, so the record would leave out what they add; '
            "check the name without them, and each package they add by its own name"
        )
    m = _PYPI.fullmatch(rest)
    if not m:
        raise UsageError(f'"{s}" is not a PyPI name with an optional version or specifier (requests, requests==2.31.0, "requests>=2.31,<3")')
    specifier = (m.group(3) or "").strip()
    pin = _PYPI_PIN.fullmatch(specifier)
    version = m.group(2) or (pin.group(1) if pin else specifier)
    return Spec("PyPI", m.group(1), version, bool(specifier) and not pin)


def _npm(s: str, rest: str) -> Spec:
    # The scope's own leading "@" is not the version separator; look past it.
    name, at, version = rest[1:].partition("@")
    name, version = rest[:1] + name, version.strip()
    if not _NPM_NAME.fullmatch(name) or (at and not _NPM_VERSION.fullmatch(version)):
        raise UsageError(f'"{s}" is not an npm name with an optional version, tag or range (npm:express, npm:@scope/name@1.2.3, "npm:express@^5")')
    return Spec("npm", name, version, bool(_NPM_RANGE.fullmatch(version)) and not EXACT_NPM.fullmatch(version))


def py_name(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name.lower())
