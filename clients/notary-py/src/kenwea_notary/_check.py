"""Ask the notary about one package, and verify the record it answers with.

The order and the meaning of each step follow packages/mcp-bridge/src/check.js:
the signature is checked against the key the signed payload names in Kenwea's
published key list, the record must be about the package that was asked for, and
the registry itself must publish the file and the hash that were signed.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import re
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, Iterable, List, Optional, Union
from urllib.parse import quote, urlsplit

from . import _ed25519, _net
from ._gates import ODD_RULE, Facts, load_state, obj, odd_fields, parse_gates, refusals
from ._pep440 import allows, same_version
from ._spec import EXACT_NPM, Spec, UsageError, parse_spec, py_name

DEFAULT_URL = "https://mcp.kenwea.com/notary/v1"
KEYS_URL = "https://www.kenwea.com/.well-known/kenwea-attestation-keys.json"

_MAX_TARBALL = 32 * 1024 * 1024
# These hold the name lookup too, which can take 15 seconds on some systems.
_PROBE_TIMEOUT = 30
# The notary answers "still running" after 45 seconds, and what surrounds that
# answer can take a few more.
_ASK_TIMEOUT = 90
_MAX_WAIT = 240
_BUSY_PAUSE = 5


class _NoAnswer(Exception):
    """There is no record to show, or it could not be checked. Exit code 3."""


class _Unverified(Exception):
    """A record came back and must not be believed. Exit code 4."""


@dataclass
class Result:
    """What came of one check.

    ``facts`` is the signed payload, and is set only when the record verified
    and is about the package that was asked for.
    """

    ecosystem: str  # "PyPI" or "npm"
    name: str
    version: str = ""  # the version the record is about, once it is known
    exit_code: int = 3  # 0 verified, 1 a gate refused, 3 no answer, 4 did not verify
    problem: str = ""  # why there is no verified record
    refusals: List[str] = field(default_factory=list)  # why the gates refused
    facts: Optional[Facts] = None
    signed: Optional[Dict[str, str]] = None  # payload and signature, to verify elsewhere
    key: str = ""  # the id and status of the published key the record verified under
    compared: str = ""  # what was compared with the registry, and what was not
    cached: bool = False  # Kenwea answered from a stored record (not signed)
    summary: str = ""  # Kenwea's own sentence about the record (not signed)
    record_url: str = ""  # the record's public page (not signed)

    @property
    def verified(self) -> bool:
        return self.facts is not None

    def as_dict(self) -> Dict[str, Any]:
        """The result as ``--json`` prints it."""
        return {
            "ecosystem": self.ecosystem,
            "name": self.name,
            "version": self.version,
            "verified": self.verified,
            "exitCode": self.exit_code,
            "problem": self.problem,
            "refusals": self.refusals,
            "facts": self.facts,
            "signedAttestation": self.signed,
            "key": self.key,
            "fileCheck": self.compared,
            "onLoad": load_state(self.facts) if self.facts is not None else None,
            "oddFields": odd_fields(self.facts) if self.facts is not None else None,
            "oddRule": ODD_RULE if self.facts is not None else None,
            "cached": self.cached,
            "summary": self.summary,
            "recordUrl": self.record_url,
        }


def check(
    package: str,
    fail_on: Union[str, Iterable[str]] = (),
    url: Optional[str] = None,
    progress: Optional[Callable[[str], None]] = None,
) -> Result:
    """Fetch the notary's record of a package and verify it here.

    ``package`` is a PyPI name (``requests``, ``requests==2.31.0``,
    ``requests>=2.31,<3``), or an npm one after ``npm:``. ``fail_on`` names
    gates, as ``--fail-on`` does. Raises UsageError, a ValueError, when either
    cannot be read; everything else is in the result.
    """
    spec = parse_spec(package)
    gates = parse_gates(fail_on)
    endpoint = notary_url(url) if url else DEFAULT_URL
    result = Result(spec.ecosystem, spec.name, "" if spec.open else spec.version)
    try:
        _fill(result, spec, endpoint, progress or (lambda _line: None))
    except _Unverified as e:
        result.exit_code, result.problem = 4, str(e)
        return result
    except (_NoAnswer, _net.NetError) as e:
        result.exit_code, result.problem = 3, str(e)
        return result
    result.refusals = refusals(gates, result.facts or {})
    result.exit_code = 1 if result.refusals else 0
    return result


def notary_url(url: str) -> str:
    """The keyless notary beside an MCP endpoint of the same host."""
    try:
        parts = urlsplit(url)
        parts.port  # raises when it is not a number
    except ValueError:
        raise UsageError(f'the endpoint is not an address: "{url}"') from None
    if not parts.hostname or not (parts.scheme == "https" or (parts.scheme == "http" and parts.hostname in _net._LOOPBACK)):
        raise UsageError(f'the endpoint must be an https address, not "{url}"')
    path = re.sub(r"/mcp/v1/?\Z", "/notary/v1", parts.path)
    return f"{parts.scheme}://{parts.netloc}{path if path != parts.path else '/notary/v1'}"


def _fill(result: Result, spec: Spec, endpoint: str, progress: Callable[[str], None]) -> None:
    tarball: Dict[str, str] = {}
    if spec.ecosystem == "npm" and not spec.open:
        # Resolved here, so the record can be tied to the tarball npm installs.
        tarball = _npm_tarball(spec.name, spec.version or "latest")
        result.version = tarball["version"]
        asked = {"artifactRef": tarball["url"]}
    elif spec.ecosystem == "npm":
        asked = {"package": f"{spec.name}@{spec.version}"}
    else:
        if not spec.version:
            spec = Spec("PyPI", spec.name, _pypi_current(spec.name), False)
            result.version = spec.version
        asked = {"package": f"pypi:{spec.name}{'' if spec.open else '@'}{spec.version}"}
    progress(f"asking Kenwea about {spec.ecosystem} {spec.name} {spec.version or result.version}")
    answer = _ask(endpoint, asked, progress)

    facts, key = verify_record(answer)
    if tarball and facts.get("artifactRef") != tarball["url"]:
        raise _Unverified(f"the signed record is about {facts.get('artifactRef')}, not {tarball['url']}")
    chosen = ""
    if not tarball:
        version = _resolved_version(spec, obj(answer.get("package")).get("resolved"))
        result.version = version
        if spec.open:
            # _resolved_version has refused a version that a specifier rules out.
            # An npm range is not read here: its rules are npm's.
            fits = spec.ecosystem == "PyPI" and allows(version, spec.version)
            said = "it fits, and whether a newer one does too was not checked here" if fits else "whether it fits was not checked here"
            chosen = f". Kenwea chose {version} for {spec.version}; {said}"
            if spec.ecosystem == "npm":
                tarball = _npm_tarball(spec.name, version)
                if facts.get("artifactRef") != tarball["url"]:
                    raise _Unverified(f"npm lists {tarball['url']} for {spec.name} {version}, the record is about {facts.get('artifactRef')}")
    if tarball:
        _match_tarball(tarball, facts)
        compared = f"the npm registry's tarball for {spec.name} {result.version} was downloaded here and matches its integrity hash and the signed sha256{chosen}"
    else:
        compared = _match_pypi(spec.name, result.version, facts) + chosen

    result.facts, result.key, result.compared = facts, key, compared
    signed = answer["signedAttestation"]
    result.signed = {"payload": signed["payload"], "signature": signed["signature"]}
    result.cached = answer.get("cached") is True
    result.summary = answer["summary"] if isinstance(answer.get("summary"), str) else ""
    page = obj(answer.get("record")).get("recordUrl")
    if isinstance(page, str) and re.fullmatch(r"https://www\.kenwea\.com/notary/r/[0-9a-f]{32}", page):
        result.record_url = page


# --- the notary ---


def _rpc(endpoint: str, method: str, params: Dict[str, Any], timeout: float) -> Any:
    message = {"jsonrpc": "2.0", "id": method, "method": method, "params": params}
    status, data = _net.request(endpoint, message, timeout, 8 * 1024 * 1024, {"MCP-Protocol-Version": "2025-11-25"})
    return status, obj(_net.read_json(data))


def _ask(endpoint: str, asked: Dict[str, str], progress: Callable[[str], None]) -> Facts:
    # The answer is not used. It names this client, and a server that says
    # nothing at all is given up on before the longer wait of the check.
    info = {"name": "kenwea-notary-py", "version": _net.VERSION}
    _rpc(endpoint, "initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": info}, _PROBE_TIMEOUT)
    deadline = time.monotonic() + _MAX_WAIT
    busy = 0
    while True:
        status, body = _rpc(endpoint, "tools/call", {"name": "kenwea_notary_check", "arguments": asked}, _ASK_TIMEOUT)
        if status != 200 or not isinstance(body.get("result"), dict):
            error = obj(body.get("error"))
            said = ": ".join(str(s) for s in (error.get("message"), obj(error.get("data")).get("detail")) if s)
            raise _NoAnswer(f"the notary answered HTTP {status}{': ' + said if said else ' and no result'}")
        answer = _tool_result(body["result"])
        code = answer.get("reasonCode")
        if code == "check_running" and time.monotonic() < deadline:
            progress("the check is still running, asking again")
            time.sleep(2)
        elif code == "runner_busy" and not busy:
            busy += 1
            progress("every sandbox is in use, asking once more")
            time.sleep(_BUSY_PAUSE)
        else:
            break
    if code == "check_running":
        raise _NoAnswer(f"the check was still running after {_MAX_WAIT} seconds; ask again later to collect it")
    if code == "runner_busy":
        raise _NoAnswer("every sandbox was in use, so nothing ran; try again shortly")
    if body["result"].get("isError"):
        raise _NoAnswer(f"the notary refused: {answer.get('error') or 'error'}: {answer.get('detail') or 'no detail given'}")
    if code == "package_unresolved":
        raise _NoAnswer(f"the notary could not resolve it ({answer.get('reason') or 'no reason given'}): {answer.get('detail') or 'no detail given'}")
    if answer.get("checked") is not True:
        raise _NoAnswer(f"nothing was checked ({answer.get('reason') or code or 'no reason given'}): {answer.get('note') or answer.get('detail') or answer.get('verdictReason') or 'no detail given'}")
    return answer


def _tool_result(result: Facts) -> Facts:
    content = result.get("content")
    first = obj(content[0]) if isinstance(content, list) and content else {}
    answer = _net.read_json(first["text"].encode("utf-8", "replace")) if isinstance(first.get("text"), str) else None
    if not isinstance(answer, dict):
        raise _NoAnswer("the notary returned no readable result")
    return answer


# --- the signature ---


def verify_record(answer: Facts) -> Any:
    """The signed facts and the key they verified under."""
    signed = obj(answer.get("signedAttestation"))
    payload, signature = signed.get("payload"), signed.get("signature")
    if not isinstance(payload, str) or not isinstance(signature, str):
        raise _Unverified("the record carries no signature")
    try:
        message = payload.encode("utf-8")
    except UnicodeEncodeError:
        raise _Unverified("the signed payload is not text") from None
    facts = _net.read_json(message)
    if not isinstance(facts, dict):
        raise _Unverified("the signed payload is not a JSON object")
    if facts.get("issuer") != "kenwea.com":
        raise _Unverified("the signed payload does not name kenwea.com as its issuer")
    keys = _published_keys()
    named = facts.get("keyId")
    if named:  # A format 2 record names its key; an older one is tried against every key.
        keys = [k for k in keys if k["keyId"] == named]
        if not keys:
            raise _Unverified(f"the record names key {named}, which is not in the published key list")
    raw = _base64(signature)
    signer = next((k for k in keys if _ed25519.verify(_base64(k["publicKeyBase64"]), message, raw)), None)
    if signer is None:
        raise _Unverified(
            "the signature does not match the payload under any published key: "
            "the record was altered, re-serialised or signed by someone else"
        )
    if signer.get("status") == "revoked":
        raise _Unverified(f"it was signed with key {signer['keyId']}, which Kenwea has revoked ({signer.get('reason') or 'no reason given'}), so it proves nothing")
    for unsigned in ("artifactRef", "contentSha256", "verdict"):
        if unsigned in answer and answer[unsigned] != facts.get(unsigned):
            raise _Unverified(f"the unsigned {unsigned} differs from the signed one")
    # An older record can lack one of these, and that is no contradiction.
    for unsigned, kind in (("level", str), ("reasonCode", str), ("installSteps", list)):
        beside, inside = answer.get(unsigned), facts.get(unsigned)
        if isinstance(beside, kind) and isinstance(inside, kind) and beside != inside:
            raise _Unverified(f"the unsigned {unsigned} differs from the signed one")
    return facts, f"{signer['keyId']} ({signer.get('status')})"


def _published_keys() -> List[Dict[str, Any]]:
    """Kenwea's keys, each kept only if its id is the one derived from the key itself."""
    try:
        status, data = _net.request(KEYS_URL, limit=1024 * 1024)
    except _net.NetError as e:
        raise _NoAnswer(f"the record could not be verified, because the published keys at {KEYS_URL} could not be read: {e}") from None
    listed = obj(_net.read_json(data)).get("keys") if status == 200 else None
    keys = [
        k for k in (listed if isinstance(listed, list) else [])
        if isinstance(k, dict)
        and k.get("algorithm") == "ed25519"
        and isinstance(k.get("publicKeyBase64"), str)
        and len(_base64(k["publicKeyBase64"])) == 32
        and hashlib.sha256(k["publicKeyBase64"].encode()).hexdigest()[:16] == k.get("keyId")
    ]
    if not keys:
        raise _NoAnswer(f"the record could not be verified, because {KEYS_URL} gave no usable key (HTTP {status})")
    return keys


def _base64(text: str) -> bytes:
    """The bytes, or none at all when this is not base64."""
    try:
        return base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError):
        return b""


# --- the registries ---


def _registry(site: str, url: str, missing: str) -> Optional[Facts]:
    """The registry's document, or None when it answers that there is none."""
    try:
        status, data = _net.request(url)
    except _net.NetError as e:
        raise _NoAnswer(f"{site} could not be read: {e}") from None
    if status == 404:
        return None
    body = _net.read_json(data) if status == 200 else None
    if not isinstance(body, dict):
        raise _NoAnswer(f"{site} did not answer for {missing}: HTTP {status}")
    return body


def _pypi_url(name: str, version: str = "") -> str:
    return f"https://pypi.org/pypi/{py_name(name)}/{quote(version, safe='') + '/' if version else ''}json"


def _pypi_current(name: str) -> str:
    """PyPI's own current version, so Kenwea cannot answer about an older release."""
    doc = _registry("PyPI", _pypi_url(name), name)
    if doc is None:
        raise _NoAnswer(f"PyPI does not list {name}. For the npm package of that name, write npm:{name}")
    version = obj(doc.get("info")).get("version")
    if not isinstance(version, str) or not version:
        raise _NoAnswer(f"PyPI names no current version of {name}; name one, as {name}==1.0.0")
    return version


def _resolved_version(spec: Spec, resolved: Any) -> str:
    """The version Kenwea says it resolved, when it is one of what was asked for."""
    if not isinstance(resolved, str):
        raise _NoAnswer("the answer does not say which version it is about")
    pypi = spec.ecosystem == "PyPI"
    bare = resolved if not pypi else resolved[5:] if resolved.startswith("pypi:") else ""
    name, _, version = bare.rpartition("@")
    if not version or (py_name(name) != py_name(spec.name) if pypi else name != spec.name):
        raise _Unverified(f"the answer is about {resolved}, not {spec.name}")
    if not pypi and not EXACT_NPM.fullmatch(version):
        raise _Unverified(f"the answer names {resolved}, which is not one version")
    if not spec.open and not same_version(version, spec.version):
        raise _Unverified(f"the answer is about version {version}, not {spec.version}")
    if pypi and spec.open and allows(version, spec.version) is False:
        raise _Unverified(f"the answer is about version {version}, which {spec.version} does not allow")
    return version


def _match_pypi(name: str, version: str, facts: Facts) -> str:
    """Whether PyPI itself lists the signed file, with the signed sha256."""
    ref = facts.get("artifactRef")
    doc = _registry("PyPI", _pypi_url(name, version), f"{name} {version}")
    if doc is None:
        raise _Unverified(f"PyPI does not list {name} {version}")
    urls = doc.get("urls")
    file = next(
        (u for u in map(obj, urls if isinstance(urls, list) else []) if u.get("packagetype") == "bdist_wheel" and u.get("url") == ref),
        None,
    )
    if file is None:
        raise _Unverified(f"PyPI does not list {ref} for {name} {version}")
    sha256 = obj(file.get("digests")).get("sha256")
    if not isinstance(sha256, str) or not sha256:
        raise _NoAnswer(f"PyPI publishes no sha256 for {name} {version}, so the record cannot be compared with it here")
    if sha256.lower() != facts.get("contentSha256"):
        raise _Unverified(f"PyPI publishes sha256 {sha256} for {name} {version}, the record {facts.get('contentSha256') or 'none'}")
    other = "" if str(ref).endswith("-none-any.whl") else ". pip may pick another file of this release on your system"
    return f"PyPI lists this file for {name} {version} with the sha256 in the signed record; the file itself was not downloaded here{other}"


def _npm_tarball(name: str, version: str) -> Dict[str, str]:
    """The tarball npm install would fetch, from the registry's manifest."""
    label = f"{name}@{version}"
    doc = _registry("the npm registry", f"https://registry.npmjs.org/{name}/{quote(version, safe='')}", label)
    if doc is None:
        raise _NoAnswer(f"the npm registry does not list {label}")
    dist = obj(doc.get("dist"))
    found = doc.get("version")
    exact = EXACT_NPM.fullmatch(version)
    if doc.get("name") != name or not isinstance(found, str) or (exact and found.partition("+")[0] != version.partition("+")[0]):
        raise _NoAnswer(f"the npm registry answered about {doc.get('name')}@{found}, not {label}")
    url = dist.get("tarball")
    if not isinstance(url, str) or not url.startswith("https://"):
        raise _NoAnswer(f"the npm registry names no tarball for {label}")
    return {
        "version": found,
        "url": url,
        "integrity": dist["integrity"] if isinstance(dist.get("integrity"), str) else "",
        "shasum": dist["shasum"] if isinstance(dist.get("shasum"), str) else "",
    }


def _match_tarball(tarball: Dict[str, str], facts: Facts) -> None:
    """Download what npm would install, and compare it with the registry and the record."""
    try:
        status, data = _net.request(tarball["url"], timeout=90, limit=_MAX_TARBALL)
    except _net.TooLarge:
        raise _Unverified("the tarball is larger than the notary reads") from None
    except _net.NetError as e:
        raise _NoAnswer(f"the tarball could not be read here, so the record was not matched to it: {e}") from None
    if status != 200:
        raise _NoAnswer(f"the tarball could not be read here, so the record was not matched to it: HTTP {status}")
    wrong = []
    if not _sri_matches(tarball["integrity"] or "sha1-" + _hex_to_base64(tarball["shasum"]), data):
        wrong.append("the downloaded tarball does not match the registry's integrity hash")
    sha256 = hashlib.sha256(data).hexdigest()
    if sha256 != facts.get("contentSha256"):
        wrong.append(f"the registry's tarball has sha256 {sha256}, the record {facts.get('contentSha256') or 'none'}")
    if wrong:
        raise _Unverified("the record is not about the bytes npm installs: " + "; and ".join(wrong))


def _hex_to_base64(text: str) -> str:
    try:
        return base64.b64encode(bytes.fromhex(text)).decode()
    except ValueError:
        return ""


def _sri_matches(integrity: str, data: bytes) -> bool:
    """Subresource Integrity: the strongest algorithm the string lists decides."""
    parts = [t.partition("-")[::2] for t in integrity.split()]
    for algorithm in ("sha512", "sha384", "sha256", "sha1"):
        digests = [d.split("?")[0] for a, d in parts if a == algorithm]
        if digests:
            return base64.b64encode(hashlib.new(algorithm, data).digest()).decode() in digests
    return False
