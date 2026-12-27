"""What --fail-on reads in a verified record, and what is worth a look in it.

A port of gateRefusals (packages/mcp-bridge/src/check.js), shown.js and odd.js.
tests/test_against_bridge.py runs both over the same records. Everything here
reads the signed facts, never the unsigned fields beside them.
"""

from __future__ import annotations

import math
import re
import unicodedata
from typing import Any, Dict, Iterable, List, Union

from ._spec import UsageError

GATES = ("install-scripts", "network", "credentials", "manual_review", "rejected")

# Records from this checker on carry decoy credentials; an older one never
# looked, so a gate on credentials cannot pass on it. Checker versions are
# dates, so they compare as strings.
_CREDENTIALS_SINCE = "2026-10-15.2"
_WHEEL_CREDENTIALS_SINCE = "2026-10-16"
_KNOWN_VERDICTS = {"approved", "notarized", "manual_review", "rejected"}
# A check that did not finish: what was seen until it stopped is not the whole.
_UNFINISHED = {
    "install_step_failed", "dependency_unavailable", "dependencies_incomplete", "dependency_too_large", "dependency_steps_not_run",
    "fallback_observer", "step_timed_out", "run_incomplete", "trace_unavailable", "runner_busy", "not_run",
}
_LOAD_CODES = {"load_sent_credentials", "load_read_credentials", "load_tried_network"}
# The codes of a wheel whose imports finished with the whole trace seen.
_WHEEL_WATCHED = {"ran_ok", "ran_tried_network", "danger_pattern", "unscanned_source"}

Facts = Dict[str, Any]


def parse_gates(fail_on: Union[str, Iterable[str]]) -> List[str]:
    parts = fail_on.split(",") if isinstance(fail_on, str) else [g for item in fail_on for g in item.split(",")]
    gates = list(dict.fromkeys(g.strip() for g in parts if g.strip()))
    for gate in gates:
        if gate not in GATES:
            raise UsageError(f'"{gate}" is not a gate; --fail-on takes one or more of: {", ".join(GATES)}')
    return gates


def obj(value: Any) -> Facts:
    return value if isinstance(value, dict) else {}


def strings(value: Any) -> List[str]:
    return [str(v) for v in value] if isinstance(value, list) else []


# Characters that show as nothing, though Unicode calls them letters or marks.
_BLANK = set("\u034f\u115f\u1160\u17b4\u17b5\u180b\u180c\u180d\u180f\u2800\u3164\uffa0") | {chr(c) for c in range(0xFE00, 0xFE10)}


def clean(text: Any, limit: int = 2000) -> str:
    """Text from a server or a package, safe to print on one line of ours.

    No escape sequences, control characters, line breaks or invisible
    formatting characters, and nothing a GitHub runner reads as a command. A run
    of blanks becomes one space: enough of them wrap a line, and what follows
    could then look like a row of ours.
    """
    s = "" if text is None else str(text)
    s = re.sub(r"(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]", "", s)
    s = re.sub(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?", "", s)
    s = "".join(" " if unicodedata.category(c) in ("Cc", "Cf", "Cs", "Zl", "Zp", "Zs") or c in _BLANK else c for c in s)
    s = re.sub(" +", " ", s)
    s = re.sub(r"^(\s*)::", r"\1: :", s).replace("##[", "## [")
    return s if len(s) <= limit else s[:limit] + "..."


# --- what a sentence of ours may repeat from a record (shown.js) ---
#
# A package chooses its host names and step names, so one can hold a sentence
# meant to pass for ours. A gate's reason repeats only short plain names.

_EVENT = re.compile(r"preinstall|install|postinstall|prepare|install \(implicit: node-gyp rebuild\)")
_VERSION = re.compile(
    r"[0-9][0-9.*]*(?:(?:a|b|rc|\.post|\.dev|-[a-z]{1,12}\.|-)[0-9]+|-(?:alpha|beta|rc|next|canary)(?:[.-][0-9][0-9-]*)?)?"
)
_METHODS = {"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT"}


def _plain(s: str, most: int, words: int) -> bool:
    return (
        len(s) <= most
        and re.fullmatch(r"[A-Za-z0-9._+-]+", s) is not None
        and len([w for w in re.split(r"[^A-Za-z0-9]+", s) if w]) <= words
    )


def shown_host(host: str) -> str:
    if re.fullmatch(r"(?:[0-9]{1,3}(?:\.[0-9]{1,3}){3}|\[[0-9a-fA-F:.]{2,45}\])(?::[0-9]{1,5})?", host) or re.fullmatch(
        r"[0-9a-fA-F]*:[0-9a-fA-F:.]{1,44}", host
    ):
        return host
    m = re.fullmatch(r"(.*?)(:[0-9]{1,5})?", host, re.S)
    name, port = (m.group(1), m.group(2) or "") if m else (host, "")
    if _plain(name, 64, 6):
        return name + port
    end = name.split(".")[-2:]
    if len(end) == 2 and all(end) and _plain(".".join(end), 64, 4):
        return f"a long name under {'.'.join(end)}"
    return "a name too long or too unusual to repeat here"


def shown_request(line: str) -> str:
    m = re.match(r"(?:([A-Za-z]+) (https?)://|(TLS|connection) to )([^/\s(?#]+)", line)
    if not m:
        return "a request"
    sent = re.search(r"\(([0-9]+ bytes sent)[^()]*\)\Z", line)
    if m.group(3):
        at = f"{m.group(3)} to {shown_host(m.group(4))}"
    else:
        at = f"{m.group(1) if m.group(1) in _METHODS else 'a request to'} {m.group(2)}://{shown_host(m.group(4))}"
    return at + (f" ({sent.group(1)})" if sent else "")


def shown_reached(observed: Any) -> List[str]:
    o = obj(observed)
    said = [shown_host(h) for h in strings(o.get("dns")) + strings(o.get("network"))]
    return list(dict.fromkeys(said + [shown_request(r) for r in strings(o.get("requests"))]))


def shown_step(label: str) -> str:
    if _EVENT.fullmatch(label):
        return label
    pkg, space, event = label.partition(" ")
    if not pkg or not space or not _EVENT.fullmatch(event):
        return "an install step"
    at = pkg.rfind("@")
    name, version = (pkg[:at], pkg[at + 1:]) if at > 0 else (pkg, "")
    if len(version) > 40 or not _VERSION.fullmatch(version):
        version = ""
    parts = name[1:].split("/") if name.startswith("@") else [name]
    plain = _plain(parts[-1], 64, 6) and (
        (len(parts) == 2 and _plain(parts[0], 40, 3)) if name.startswith("@") else True
    )
    return f"{name}{'@' + version if version else ''} {event}" if plain else "an install step in its dependencies"


# --- the gates ---


def reached(observed: Any) -> List[str]:
    o = obj(observed)
    return strings(o.get("dns")) + strings(o.get("network")) + strings(o.get("requests"))


def is_wheel(facts: Facts) -> bool:
    return not isinstance(facts.get("installSteps"), list) and re.fullmatch(
        r"https://files\.pythonhosted\.org/[^?#]+\.whl", str(facts.get("artifactRef"))
    ) is not None


def _wheel(gate: str, facts: Facts) -> List[str]:
    """Why a behaviour gate refuses a wheel's record.

    A wheel has no install step: pip unpacks it and runs nothing of it. What was
    watched is the import.
    """
    o = obj(facts.get("observed"))
    hosts, sent, read = shown_reached(o), strings(o.get("credentialsSent")), strings(o.get("credentialsRead"))
    found = []
    if gate == "network" and hosts:
        found.append(f"importing it tried to reach the network ({', '.join(hosts)}) and --fail-on network is set")
    if gate != "install-scripts" and sent:
        found.append(f"importing it tried to send a credential ({'; '.join(map(clean, sent))}) and --fail-on {gate} is set")
    if gate == "credentials" and read:
        found.append(f"importing it opened a credential file ({'; '.join(map(clean, read))}) and --fail-on credentials is set")
    if found:
        return found
    cannot = f"so --fail-on {gate} cannot pass"
    code, checker = facts.get("reasonCode"), facts.get("checker")
    if obj(facts.get("dependencies")).get("complete") is not True:
        return [
            "the record does not show that every dependency came as a wheel, and pip may build one from source, "
            f"which runs its code at install, {cannot}"
        ]
    if gate == "install-scripts":
        return []
    if code not in _WHEEL_WATCHED:
        return [f"importing it did not finish under a whole trace ({clean(code)}), {cannot}"]
    if not isinstance(facts.get("observed"), dict) or o.get("truncated"):
        return [f"the record cannot say what importing it attempted, {cannot}"]
    if gate == "credentials" and not (isinstance(checker, str) and checker >= _WHEEL_CREDENTIALS_SINCE):
        return [f"the record is from checker {clean(checker or 'unknown')}, which did not plant decoy credentials for Python, {cannot}"]
    return []


def _steps(steps: List[str]) -> str:
    return f"{len(steps)} install step{'' if len(steps) == 1 else 's'} ({', '.join(map(shown_step, steps))})"


def refusals(gates: Iterable[str], facts: Facts) -> List[str]:
    """Why these gates refuse these signed facts; empty when they pass.

    What the record does not say is a refusal: a gate cannot pass on silence.
    """
    why: List[str] = []
    verdict = facts.get("verdict") if isinstance(facts.get("verdict"), str) else ""
    code = facts.get("reasonCode")
    steps = strings(facts["installSteps"]) if isinstance(facts.get("installSteps"), list) else None
    unfinished = facts.get("level") == "unfinished" or code in _UNFINISHED
    dep_steps = strings(obj(facts.get("dependencies")).get("installSteps"))
    has_observed = isinstance(facts.get("observed"), dict)
    observed = obj(facts.get("observed"))
    # The package imported once after its install, as an application would.
    load = obj(obj(facts.get("load")).get("observed"))
    load_sent, load_read = strings(load.get("credentialsSent")), strings(load.get("credentialsRead"))
    # An empty step list means "nothing runs at install" only when the record
    # says so in its reason code.
    nothing_runs = steps == [] and (code == "no_install_steps" or (code in _LOAD_CODES and not dep_steps))
    unknown = f"the check did not find out what runs at install ({clean(code)}), so --fail-on %s cannot pass"
    for gate in gates:
        if gate in ("rejected", "manual_review"):
            if verdict not in _KNOWN_VERDICTS:
                why.append(f'the verdict "{clean(verdict)}" is not one this client knows, so --fail-on {gate} cannot pass')
            elif verdict == "rejected" or verdict == gate:
                why.append(f'verdict "{verdict}" is at or past --fail-on {gate}')
        elif is_wheel(facts):
            why += _wheel(gate, facts)
        elif gate == "install-scripts":
            if steps is None:
                why.append("the record does not say what runs at install, so --fail-on install-scripts cannot pass")
            elif steps:
                why.append(f"it runs {_steps(steps)} and --fail-on install-scripts is set")
            elif dep_steps:
                why.append(f"its dependencies run {_steps(dep_steps)} and --fail-on install-scripts is set")
            elif not nothing_runs:
                why.append(unknown % gate)
        elif gate == "network":
            if reached(load):
                why.append(
                    "loading it once after install, as an application would, tried to reach the network "
                    f"({', '.join(shown_reached(load))}) and --fail-on network is set"
                )
            if load_sent:
                why.append(f"loading it once after install tried to send a credential ({'; '.join(map(clean, load_sent))}) and --fail-on network is set")
            if nothing_runs:
                continue
            if steps == [] and not dep_steps:
                why.append(unknown % gate)
            elif unfinished and not reached(observed) and not strings(observed.get("credentialsSent")):
                why.append(f"the check of its install steps did not finish ({clean(code)}), so the record cannot say what they would have reached and --fail-on network cannot pass")
            elif not has_observed or observed.get("truncated"):
                why.append("the record cannot say what was attempted, so --fail-on network cannot pass")
            else:
                if reached(observed):
                    why.append(f"it tried to reach the network ({', '.join(shown_reached(observed))}) and --fail-on network is set")
                sent = strings(observed.get("credentialsSent"))
                if sent:
                    why.append(f"it tried to send a credential ({'; '.join(map(clean, sent))}) and --fail-on network is set")
        elif gate == "credentials":
            touched = [f"sent {s}" for s in load_sent] + [f"read {s}" for s in load_read]
            if touched:
                why.append(f"loading it once after install handled credentials ({'; '.join(map(clean, touched))}) and --fail-on credentials is set")
            if nothing_runs:
                continue
            checker = facts.get("checker")
            if not isinstance(checker, str) or checker < _CREDENTIALS_SINCE:
                why.append(f"the record is from checker {clean(checker or 'unknown')}, which did not plant decoy credentials, so --fail-on credentials cannot pass")
            elif not has_observed or observed.get("truncated") or (unfinished and not strings(observed.get("credentialsSent")) and not strings(observed.get("credentialsRead"))):
                why.append("the record cannot say what the install steps did with credentials, so --fail-on credentials cannot pass")
            else:
                touched = [f"sent {s}" for s in strings(observed.get("credentialsSent"))]
                touched += [f"read {s}" for s in strings(observed.get("credentialsRead"))]
                if touched:
                    why.append(f"an install step handled credentials ({'; '.join(map(clean, touched))}) and --fail-on credentials is set")
        else:
            why.append(f'unknown gate "{clean(gate)}"')
    return why


def load_state(facts: Facts) -> str:
    """Whether the load ran, in one phrase; "" for a record that has none, as a wheel's.

    The network and credentials gates read what an npm package's load did, so a
    load that did not run, or did not finish, does not trip them, and a reader
    has to be told.
    """
    phases = facts.get("phases")
    phase = next((p for p in map(obj, phases if isinstance(phases, list) else []) if p.get("name") == "load"), {})
    if not facts.get("load") and not phase and not isinstance(facts.get("installSteps"), list):
        return ""
    cause = phase.get("cause")
    if not isinstance(cause, str) or not cause:
        cause = f"stopped by {phase['blockedBy']}, which did not finish" if phase.get("blockedBy") else ""
    why = f" ({clean(cause, 200)})" if cause else ""
    if not obj(facts.get("load")).get("ran"):
        return f"did not run{why}"
    status = phase.get("status")
    return "ran" if status in (None, "completed") else f"ran, {clean(status, 40).replace('_', ' ')}{why}"


# --- what the record holds beyond its level (odd.js) ---

# The rule is written out in the @kenwea/mcp README. A change to what is counted
# or how an item is worded needs a new name there and here.
ODD_RULE = "odd-1"


def odd_fields(facts: Facts) -> List[str]:
    odd: List[str] = []
    phases = facts.get("phases")
    for p in phases if isinstance(phases, list) else []:
        p = obj(p)
        if p.get("blockedBy") or p.get("status") not in ("failed", "blocked", "not_reached"):
            continue
        cause = p["cause"] if isinstance(p.get("cause"), str) else ""
        if p.get("name") == "load" and (re.search(r"entry is a \.\w+ file", cause, re.A) or "expects a browser" in cause):
            continue
        first = cause.split(";")[0].strip()
        said = f" ({first[:90] + '...' if len(first) > 90 else first})" if cause else ""
        odd.append(f"{p.get('name')} {p['status'].replace('_', ' ', 1)}{said}")
    observed, load = obj(facts.get("observed")), obj(obj(facts.get("load")).get("observed"))
    missing = list(dict.fromkeys(strings(observed.get("missing")) + strings(load.get("missing"))))
    if missing:
        odd.append(f"a step looked for {', '.join(missing)} and did not find it")
    if observed.get("truncated") or load.get("truncated"):
        odd.append("the trace was cut, so it may be incomplete")
    try:
        lost = float(obj(facts.get("sandbox")).get("traceLost") or 0)
    except OverflowError:
        lost = math.inf
    except (TypeError, ValueError):
        lost = 0
    if lost > 0:
        odd.append(f"{'Infinity' if math.isinf(lost) else format(lost, '.0f')} trace events were lost")
    if obj(facts.get("dependencies")).get("complete") is False:
        odd.append("the dependency tree was not complete")
    return odd
