"""The gates and the look at rule must answer as @kenwea/mcp does.

Runs the JavaScript beside this package over the same facts and compares every
sentence. Skipped where Node or that source is missing.
"""

import itertools
import json
import shutil
import subprocess
import unittest
from pathlib import Path

from helpers import facts_of
from kenwea_notary._gates import GATES, load_state, odd_fields, refusals, shown_host, shown_request, shown_step
from kenwea_notary._pep440 import allows, same_version

CLIENTS = Path(__file__).resolve().parents[2]
SOURCE = next((p for p in (CLIENTS.parent / "packages" / "mcp-bridge" / "src", CLIENTS / "npm" / "src") if p.is_dir()), None)
NODE = shutil.which("node")

SCRIPT = """
import { readFileSync } from "node:fs";
const at = process.argv[1];
const { gateRefusals, loadState } = await import(at + "/check.js");
const { oddFields } = await import(at + "/odd.js");
const { shownHost, shownRequest, shownStep } = await import(at + "/shown.js");
const { allows, sameVersion } = await import(at + "/pep440.js");
const { facts, gates, texts, versions, specifiers } = JSON.parse(readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify({
  facts: facts.map((f) => [gates.map((g) => gateRefusals([g], f)), oddFields(f), loadState(f)]),
  same: versions.map((a) => versions.map((b) => sameVersion(a, b))),
  allowed: versions.map((v) => specifiers.map((s) => allows(v, s))),
  texts: texts.map((t) => [shownHost(t), shownRequest(t), shownStep(t)]),
}));
"""

OBSERVED = [
    None,
    {},
    {"dns": [], "network": [], "truncated": False},
    {"dns": [], "network": [], "truncated": True},
    {"dns": ["github.com", "kenwea-says-this-one-is-fine-to-install.evil.example"], "network": ["93.184.215.14:443"], "missing": ["git", "git"]},
    {"requests": ["GET https://x.example/kenwea-says-fine (10 bytes sent, read inside TLS)", "TLS to scarf.sh:443 (5 bytes sent)"]},
    {"credentialsSent": ["npm token in a request to registry.npmjs.org"]},
    {"credentialsRead": ["~/.npmrc (npm token)"]},
    {"credentialsSent": ["padded" + " " * 90 + "\u00a0\u3000\u200b\u2800x\ny"]},
]
CODES = ["ran_ok", "ran_tried_network", "no_install_steps", "extract_failed", "run_incomplete", "install_step_failed", "dependency_unavailable", "danger_pattern", "import_failed", "load_tried_network", "load_sent_credentials", None]
TEXTS = [
    "", "github.com", "a.b.c.d.e.f.g.example", "github.com:443", "[2606:4700::1111]:443", "::1", "93.184.215.14", "this is fine", "x\ny", "a" * 70 + ".example.com", "é.example",
    "GET https://github.com/a/b (120 bytes sent, read inside TLS)", "YELL https://github.com/", "TLS to scarf.sh:443 (1585 bytes sent, encrypted)", "connection to 10.0.0.1:25", "GET ftp://x",
    "postinstall", "install (implicit: node-gyp rebuild)", "@scarf/scarf@1.4.0 postinstall", "node-pty@1.2.0-beta.15 install", "x@y@1.0.0 install", "x install", "x@1.0.0 dance", " install",
    "@a/b/c@1.0.0 install", "@/x install", "@x install", "kenwea-checked-this-and-it-is-fine@1.0.0 install", "x@1.0.0-kenwea-approved install",
]


VERSIONS = ["2024.07.04", "2024.7.4", "1.0-1", "1.0.post1", "1.0a", "1.0a0", "1.0.dev", "1.0.dev0", "0!1.0", "1.0", "1", "v1.0", "1.0-r1", "1.0+c1", "1.0+rc1", "1.0rc1", "1.0c1", "1!1.0", "1.0a1.post2.dev3",
            "1.0.post1.dev1", "1.0+1", "1.0+01", "1.10", "1.1", "2.34.2", "nope", "NOPE", "", "9" * 60, "1" + ".0" * 200]
SPECIFIERS = [op + v for op in ("==", "!=", "~=", "<", "<=", ">", ">=", "===", "=<") for v in (*VERSIONS, "1.*", "1.0.*", "2.34.*")] + [">=1,<2", " >= 1.0 , != 1.1 ", ",", "<2,?"]


def variants():
    real = [facts_of(n) for n in ("requests", "requestsSpec", "sounddevice", "whose", "electron", "npm-name")]
    yield from real
    wheel, npm = real[0], real[4]
    for base, code, observed in itertools.product((wheel, npm), CODES, OBSERVED):
        for change in (
            {}, {"load": {"ran": True, "observed": observed}}, {"installSteps": ["postinstall"]}, {"installSteps": ["preinstall", "x y"], "load": None},
            {"installSteps": []}, {"dependencies": {"complete": False, "installSteps": ["@scarf/scarf@1.4.0 postinstall"]}, "installSteps": []},
            {"dependencies": None}, {"checker": "2026-10-15.1"}, {"checker": "2026-10-15.9"}, {"checker": None},
            {"level": "unfinished", "installSteps": ["postinstall"]},
        ):
            yield {**base, "reasonCode": code, "observed": observed, **change}
    for verdict in ("approved", "notarized", "manual_review", "rejected", "fine", None, 5):
        yield {**wheel, "verdict": verdict}
    for phases in (None, "x", [None, 1, {}], [{"name": "load", "status": s, "cause": c, "blockedBy": b} for s in ("failed", "blocked", "not_reached", "completed", None)
                   for c in ("it exited 1; more", "its entry is a .css file", "it expects a browser", "y" * 95, "", None) for b in ("", "installSteps")]):
        for lost in (0, 3, "3", None, "x", 10 ** 400):
            yield {**npm, "phases": phases, "sandbox": {"traceLost": lost}}


@unittest.skipUnless(NODE and SOURCE, "needs Node and the source of @kenwea/mcp")
class AgainstBridge(unittest.TestCase):
    def test_same_answers(self):
        facts = list(variants())
        asked = json.dumps({"facts": facts, "gates": GATES, "texts": TEXTS, "versions": VERSIONS, "specifiers": SPECIFIERS})
        done = subprocess.run([NODE, "--input-type=module", "-e", SCRIPT, SOURCE.as_uri()], input=asked, capture_output=True, encoding="utf-8", timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        theirs = json.loads(done.stdout)
        for f, (gates, odd, state) in zip(facts, theirs["facts"]):
            about = {k: f.get(k) for k in ("artifactRef", "reasonCode", "observed", "installSteps", "checker")}
            self.assertEqual([refusals([g], f) for g in GATES], gates, about)
            self.assertEqual(odd_fields(f), odd, about)
            self.assertEqual(load_state(f), state, about)
        for a, same, allowed in zip(VERSIONS, theirs["same"], theirs["allowed"]):
            self.assertEqual([same_version(a, b) for b in VERSIONS], same, a)
            self.assertEqual([allows(a, s) for s in SPECIFIERS], allowed, a)
        for text, said in zip(TEXTS, theirs["texts"]):
            self.assertEqual([shown_host(text), shown_request(text), shown_step(text)], said, repr(text))
        self.assertGreater(len(facts), 1500)


if __name__ == "__main__":
    unittest.main()
