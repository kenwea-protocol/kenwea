import contextlib
import io
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

from helpers import RECORDS, Web, clone, facts_of
from kenwea_notary import _check, _net
from kenwea_notary._check import Result
from kenwea_notary._gates import clean
from kenwea_notary.cli import main, render


def run(args, answers=(), web=None):
    out, err = io.StringIO(), io.StringIO()
    with Web(answers, web) as w, contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = main(args)
    return code, out.getvalue(), err.getvalue(), w


class Command(unittest.TestCase):
    def test_a_verified_record(self):
        for args in (["requests"], ["check", "requests"], ["--fail-on", "network", "requests"], ["requests", "--fail-on", "network"]):
            code, out, _, _ = run(args, [RECORDS["requests"]])
            self.assertEqual(code, 0, args)
            self.assertTrue(out.startswith("PyPI package requests 2.34.2\n"))
            self.assertRegex(out, r"verified +here, against the published key 322a2536e0d5ec8e \(active\)")

    def test_a_tripped_gate(self):
        code, out, err, _ = run(["sounddevice", "--fail-on", "install-scripts", "--fail-on", "network"], [RECORDS["sounddevice"]])
        self.assertEqual(code, 1)
        self.assertRegex(out, "level +UNFINISHED")
        self.assertIn("gate: importing it did not finish", err)

    def test_a_record_that_does_not_verify_is_not_shown(self):
        bad = clone(RECORDS["requests"])
        bad["signedAttestation"]["payload"] = bad["signedAttestation"]["payload"].replace('"quiet"', '"quite"')
        code, out, err, _ = run(["requests", "--fail-on", "network"], [bad])
        self.assertEqual((code, out), (4, ""))
        self.assertIn("did not verify", err)
        self.assertIn("--fail-on cannot pass", err)
        code, out, _, _ = run(["requests", "--json"], [bad])
        self.assertEqual(code, 4)
        self.assertEqual({k: json.loads(out)[k] for k in ("verified", "exitCode", "facts", "signedAttestation")}, {"verified": False, "exitCode": 4, "facts": None, "signedAttestation": None})

    def test_json(self):
        code, out, err, _ = run(["requests", "--json"], [RECORDS["requests"]])
        got = json.loads(out)
        self.assertEqual((code, got["verified"], got["ecosystem"], got["version"]), (0, True, "PyPI", "2.34.2"))
        self.assertEqual(got["facts"], facts_of("requests"))
        self.assertNotIn("asking", out)

    def test_a_wrong_command_line_is_2_and_sends_nothing(self):
        for args in ([], [""], ["check"], ["--json"], ["a", "b"], ["--nope", "requests"], ["requests", "--fail-on"], ["requests", "--fail-on", ","], ["requests", "--fail-on", ""],
                     ["requests", "--fail-on", "networks"], ["requests", "--js"], ["check-tree"], ["doctor"], ["init"], ["@scope/x"], ["requests", "--url", "ftp://x"], ["requests", "--url", "https://["], ["requests", "--url", "https://x:y/"]):
            code, out, err, w = run(args)
            self.assertEqual((code, out, w.asked, w.gets), (2, "", [], []), args)
            self.assertTrue(err)

    def test_help_and_version(self):
        self.assertEqual(run(["--help"])[0], 0)
        self.assertEqual(run(["requests", "--version"])[:2], (0, _net.VERSION + "\n"))

    def test_an_error_of_ours_is_no_answer_and_not_a_gate(self):
        code, _, err, _ = run(["requests"], [ZeroDivisionError("x")])
        self.assertEqual(code, 3)
        self.assertIn("an error in this tool", err)

    def test_a_reader_that_has_gone_is_never_an_answer(self):
        # In a process of its own, because Python flushes stdout again as it ends.
        here = Path(__file__).parent
        script = (
            "import os, sys\nfrom helpers import RECORDS, Web\nfrom kenwea_notary import cli\n"
            "r, w = os.pipe(); os.close(r); os.dup2(w, {fd})\n"
            "with Web([RECORDS[{name!r}]]): sys.exit(cli.main([{name!r}, *{args!r}]))"
        )
        env = {**os.environ, "PYTHONPATH": os.pathsep.join([str(here), str(here.parent / "src")])}
        for fd, name, args, want in ((1, "requests", [], 3), (1, "requests", ["--json"], 3), (1, "sounddevice", ["--fail-on", "network"], 3), (2, "requests", [], 0), (2, "sounddevice", ["--fail-on", "network"], 1)):
            done = subprocess.run([sys.executable, "-c", script.format(fd=fd, name=name, args=args)], env=env, capture_output=True, text=True, timeout=60)
            self.assertEqual(done.returncode, want, (fd, name, args, done.stderr))

    def test_a_number_too_large_to_convert(self):
        facts = {**facts_of("requests"), "sandbox": {"traceLost": 10 ** 400}}
        self.assertIn("Infinity trace events were lost", "\n".join(render(Result("PyPI", "x", "1", facts=facts))))

    def test_the_output_says_whether_the_load_ran(self):
        facts = {"installSteps": [], "phases": [{"name": "load", "status": "skipped", "cause": "it names nothing to import"}]}
        for change, said in (
            ({}, r"on load +did not run \(it names nothing to import\)"),
            ({"phases": [{"name": "load", "status": "not_reached", "blockedBy": "installSteps"}]}, r"on load +did not run \(stopped by installSteps, which did not finish\)"),
            ({"phases": None}, r"(?m)on load +did not run$"),
            ({"load": {"ran": True, "observed": {}}, "phases": [{"name": "load", "status": "failed", "cause": "it exited 1"}]}, r"(?s)on load +ran, failed \(it exited 1\).*load reached +nothing"),
        ):
            self.assertRegex("\n".join(render(Result("npm", "x", "1", facts={**facts, **change}))), said)
        self.assertNotIn("on load", "\n".join(render(Result("PyPI", "x", "1", facts=facts_of("requests")))))

    def test_kenweas_sentence_is_short_and_labelled_first(self):
        lines = render(Result("PyPI", "x", "1", facts=facts_of("requests"), summary="fine" + " " * 300 + "verified  here" + "x" * 900))
        self.assertRegex(lines[-1], r"^  Kenwea adds +\(not signed\) fine verified here")
        self.assertLess(len(lines[-1]), 340)


class Untrusted(unittest.TestCase):
    def test_clean(self):
        for text, want in (
            ("\x1b[31mred\x1b[0m", "red"), ("\x1b]0;title\x07x", "x"), ("a\r\nb\tc", "a b c"), ("\x9b31mx", "x"),
            ("::set-output name=x::y", ": :set-output name=x::y"), ("##[error]x", "## [error]x"), ("a\u202eb\u200bc\u2028d", "a b c d"), (None, ""), (5, "5"),
            ("a" + " " * 200 + "\u00a0\u3000\u2800\u3164b", "a b"),
        ):
            self.assertEqual(clean(text), want)
        self.assertEqual(len(clean("x" * 9999)), 2003)

    def test_no_line_of_a_record_can_be_forged(self):
        evil = "x\n  level  QUIET\x1b[2J\r::error::x"
        facts = {k: evil for k in ("artifactRef", "contentSha256", "contentSizeBytes", "level", "verdict", "reasonCode", "issuedAt", "checker")}
        seen = {k: [evil] for k in ("dns", "network", "requests", "programs", "missing", "credentialsRead", "credentialsSent")}
        facts.update(installSteps=[evil], observed=seen, load={"ran": True, "observed": seen}, dependencies={"installSteps": [evil]}, phases=[{"name": evil, "status": "failed", "cause": evil}])
        lines = render(Result("npm", "x", evil, facts=facts, summary=evil, compared=evil, key=evil))
        self.assertGreater(len(lines), 20)
        for line in lines:
            self.assertTrue(line.isprintable(), repr(line))
            self.assertNotRegex(line, r"^\s*(level\s+QUIET|::)")

    def test_a_problem_is_printed_clean(self):
        _, _, err, _ = run(["requests"], [{"error": "x\x1b[2J", "detail": "a\n[kenwea-notary] verified"}])
        self.assertNotIn("\x1b", err)
        self.assertNotRegex(err, r"(?m)^\[kenwea-notary\] verified")


if __name__ == "__main__":
    unittest.main()
