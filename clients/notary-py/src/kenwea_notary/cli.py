"""The kenwea-notary command."""

from __future__ import annotations

import argparse
import json
import os
import sys
from contextlib import suppress
from typing import Any, Callable, List, NoReturn, Optional, Tuple

from ._check import Result, check
from ._gates import GATES, ODD_RULE, clean, is_wheel, load_state, obj, odd_fields, reached, strings
from ._net import VERSION
from ._spec import UsageError

_HELP = """\
{prog}: what does a package do when you install it?

Usage:
  {prog} <package> [--fail-on <gates>] [--json]

A name without a prefix is a PyPI project. Write npm: in front of an npm one.
  requests   requests==2.31.0   "requests>=2.31,<3"
  npm:express   npm:@scope/name@1.2.3   "npm:express@^5"

Options:
  --fail-on <gates>   exit 1 when the signed record trips a gate; comma separated:
                      {gates}
  --json              print the result as JSON on stdout
  --url <endpoint>    another notary (env: KENWEA_MCP_URL)
  -h, --help          show this help
  -v, --version       show the version

Exit codes: 0 verified and no gate tripped, 1 a gate tripped, 2 wrong command line,
3 no answer, 4 the record did not verify.
"""

# Commands of the npm package of the same name. Here they would be read as PyPI
# projects, so they are refused with the way to say which one was meant.
_NPM_ONLY = ("check-tree", "doctor", "init")


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        raise UsageError(message)


def _discard(stream: Any) -> None:
    """Send a stream nobody reads to nowhere.

    Python flushes it once more as it ends, and a failure then changes the exit code.
    """
    with suppress(OSError, ValueError, AttributeError):
        os.dup2(os.open(os.devnull, os.O_WRONLY), stream.fileno())


def main(argv: Optional[List[str]] = None, prog: str = "kenwea-notary", version: str = VERSION) -> int:
    def say(line: str) -> None:
        # The exit code still answers when there is no stderr to write to.
        try:
            sys.stderr.write(f"[{prog}] {clean(line)}\n")
            sys.stderr.flush()
        except (OSError, ValueError, AttributeError):
            _discard(sys.stderr)

    try:
        for stream in (sys.stdout, sys.stderr):
            # A console that cannot show a character gets an escape, not a crash.
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(errors="backslashreplace")
        code = _run(argv, prog, version, say)
        if sys.stdout is None:
            raise OSError("there is no stdout to write the answer to")
        sys.stdout.flush()
        return code
    except KeyboardInterrupt:
        return 130
    except Exception as e:  # never exit 1 or 0, which would read as an answer
        say(f"no answer, because of an error in this tool: {type(e).__name__}: {e}")
        _discard(sys.stdout)
        return 3


def _run(argv: Optional[List[str]], prog: str, version: str, say: Callable[[str], None]) -> int:
    args = sys.argv[1:] if argv is None else argv
    text = _HELP.format(prog=prog, gates=", ".join(GATES))
    if not args:
        # Exit 2, so that a CI job whose package variable is empty does not pass.
        sys.stderr.write(text)
        return 2
    parser = _Parser(prog=prog, add_help=False, allow_abbrev=False)
    parser.add_argument("words", nargs="*")
    parser.add_argument("--fail-on", action="append")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--url", default=os.environ.get("KENWEA_MCP_URL") or None)
    parser.add_argument("-h", "--help", action="store_true")
    parser.add_argument("-v", "--version", action="store_true")
    try:
        options = parser.parse_intermixed_args(args)
        if options.help:
            sys.stdout.write(text)
            return 0
        if options.version:
            print(version)
            return 0
        words = options.words
        if words[:1] == ["check"]:  # as in kenwea-notary check <package> on npm
            words = words[1:]
        elif words and words[0] in _NPM_ONLY:
            raise UsageError(f"{words[0]} is a command of the npm package (npx {prog} {words[0]}); for the PyPI project of that name write pypi:{words[0]}")
        if len(words) != 1:
            raise UsageError("name one package" + (f", not {len(words)}" if words else ""))
        if options.fail_on is not None and not any(g.strip() for v in options.fail_on for g in v.split(",")):
            raise UsageError(f"--fail-on takes one or more of: {', '.join(GATES)}")
        result = check(words[0], options.fail_on or (), options.url, say)
    except UsageError as e:
        say(str(e))
        say(f"run {prog} --help for usage")
        return 2

    if options.json:
        print(json.dumps(result.as_dict(), indent=2))
    elif result.verified:
        print("\n".join(render(result)))
    if not result.verified:
        label = f"{result.ecosystem} {result.name} {result.version}".rstrip()
        say(f"{label}: {'the record did not verify' if result.exit_code == 4 else 'no answer'}: {result.problem}")
        if options.fail_on:
            say("gate: there is no verified record, so --fail-on cannot pass")
    for why in result.refusals:
        say(f"gate: {why}")
    return result.exit_code


def _listed(values: List[str], empty: str = "nothing") -> str:
    shown = [clean(v, 300) for v in values[:20]]
    return (", ".join(shown) or empty) + (f" and {len(values) - 20} more" if len(values) > 20 else "")


def render(result: Result) -> List[str]:
    """The verified record as lines of text. All of it is signed, except where it says so."""
    facts = result.facts or {}
    rows: List[Tuple[str, str]] = [
        ("file", clean(facts.get("artifactRef"))),
        ("sha256", f"{clean(facts.get('contentSha256'))} ({clean(facts.get('contentSizeBytes'))} bytes)"),
        ("level", clean(facts.get("level") or "not stated").upper()),
        ("verdict", f"{clean(facts.get('verdict')).upper()} ({clean(facts.get('reasonCode'))})"),
    ]
    if is_wheel(facts):
        rows.append(("at install", "pip runs nothing of a wheel; what follows is its import"))
    elif isinstance(facts.get("installSteps"), list):
        rows.append(("at install", _listed(strings(facts["installSteps"]))))
        inherited = strings(obj(facts.get("dependencies")).get("installSteps"))
        if inherited:
            rows.append(("in its tree", _listed(inherited)))
    rows += _observed(facts.get("observed"), "")
    state = load_state(facts)
    if state:
        rows.append(("on load", state))
    load = obj(facts.get("load"))
    if load.get("ran"):
        rows += _observed(load.get("observed"), "load ")
    odd = odd_fields(facts)
    rows.append(("look at", f"{len(odd)} (rule {ODD_RULE}): {'; '.join(map(clean, odd))}" if odd else f"nothing else in the record (rule {ODD_RULE})"))
    rows.append(("signed", f"{clean(facts.get('issuedAt') or 'at an unstated time')}, checker {clean(facts.get('checker'))}{'; a stored record, nothing ran now' if result.cached else ''}"))
    rows.append(("verified", f"here, against the published key {clean(result.key)}"))
    rows.append(("compared", clean(result.compared)))
    if result.record_url:
        rows.append(("record", result.record_url))
    if result.summary:
        rows += [("", ""), ("Kenwea adds", f"(not signed) {clean(result.summary, 300)}")]
    width = max(len(label) for label, _ in rows)
    title = f"{result.ecosystem} package {result.name} {clean(result.version)}"
    return [title, ""] + [f"  {label:<{width}}  {value}".rstrip() for label, value in rows]


def _observed(observed: Any, prefix: str) -> List[Tuple[str, str]]:
    if not isinstance(observed, dict):
        return []
    cut = " (the trace was cut, so this may be incomplete)" if observed.get("truncated") else ""
    rows = [(prefix + "reached", _listed(reached(observed)) + cut)]
    for label, name, note in (
        ("started", "programs", ""),
        ("not found", "missing", ""),
        ("read creds", "credentialsRead", " (decoys)"),
        ("SENT creds", "credentialsSent", " (decoys)"),
    ):
        values = strings(observed.get(name))
        if values:
            rows.append((prefix + label, _listed(values) + note))
    return rows
