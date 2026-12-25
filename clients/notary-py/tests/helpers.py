"""A fake web, and Ed25519 signing for the test records only."""

import base64
import copy
import hashlib
import json
from pathlib import Path
from unittest import mock

from kenwea_notary import _check, _ed25519, _net

FIXTURES = json.loads((Path(__file__).parent / "fixtures" / "records.json").read_text(encoding="utf-8"))
RECORDS, WEB = FIXTURES["records"], FIXTURES["web"]


def facts_of(name):
    return json.loads(RECORDS[name]["signedAttestation"]["payload"])


def _secret(seed):
    h = hashlib.sha512(seed).digest()
    return (int.from_bytes(h[:32], "little") & ((1 << 254) - 8)) | (1 << 254), h[32:]


def public_key(seed):
    return _ed25519._encode(_ed25519._multiply(_secret(seed)[0], _ed25519._BASE))


def sign(seed, message):
    a, prefix = _secret(seed)
    r = int.from_bytes(hashlib.sha512(prefix + message).digest(), "little") % _ed25519._L
    big_r = _ed25519._encode(_ed25519._multiply(r, _ed25519._BASE))
    k = int.from_bytes(hashlib.sha512(big_r + public_key(seed) + message).digest(), "little")
    return big_r + ((r + k * a) % _ed25519._L).to_bytes(32, "little")


class Key:
    def __init__(self, seed, status, **more):
        self.seed = seed * 32
        text = base64.b64encode(public_key(self.seed)).decode()
        self.id = hashlib.sha256(text.encode()).hexdigest()[:16]
        self.entry = {"keyId": self.id, "algorithm": "ed25519", "publicKeyBase64": text, "status": status, **more}


ACTIVE, REVOKED, STRANGER = Key(b"a", "active"), Key(b"r", "revoked", reason="it was copied"), Key(b"s", "active")


def record(facts, key=ACTIVE, **unsigned):
    """An answer as the notary gives it: unsigned fields beside a signed payload."""
    facts = {"issuer": "kenwea.com", "format": 2, "keyId": key.id, **facts}
    payload = json.dumps({k: v for k, v in facts.items() if v is not None})
    signature = base64.b64encode(sign(key.seed, payload.encode())).decode()
    signed = {"payload": payload, "signature": signature}
    same = {k: facts[k] for k in ("artifactRef", "contentSha256", "verdict") if k in facts}
    return {"checked": True, **same, **unsigned, "signedAttestation": signed}


class Web:
    """Stands in for _net.request. Values: a JSON body, bytes, a status, or an exception."""

    def __init__(self, answers, web=None, own_keys=False):
        self.answers = list(answers)
        keys = {_check.KEYS_URL: {"keys": [ACTIVE.entry, REVOKED.entry]}} if own_keys else {}
        self.web = {**WEB, **keys, **(web or {})}
        self.gets, self.asked = [], []

    def __call__(self, url, body=None, timeout=30, limit=0, headers=None):
        if body is None:
            self.gets.append(url)
            found = self.web.get(url, 404)
        elif body["method"] == "initialize":
            found = {"result": {}}
        else:
            self.asked.append(body["params"]["arguments"])
            found = self.answers.pop(0)
            if isinstance(found, dict) and "raw" in found:
                found = found["raw"]
            elif isinstance(found, dict):
                refused = {"isError": True} if "error" in found and "checked" not in found else {}
                found = {"result": {"content": [{"type": "text", "text": json.dumps(found)}], **refused}}
        if isinstance(found, Exception):
            raise found
        if isinstance(found, int):
            return found, b""
        return 200, found if isinstance(found, bytes) else json.dumps(found).encode()

    def __enter__(self):
        self._patches = [mock.patch.object(_net, "request", self), mock.patch.object(_check.time, "sleep")]
        for p in self._patches:
            p.start()
        return self

    def __exit__(self, *_):
        for p in self._patches:
            p.stop()


clone = copy.deepcopy
