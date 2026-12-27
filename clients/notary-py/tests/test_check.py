import base64
import hashlib
import unittest
from unittest import mock

from helpers import ACTIVE, RECORDS, REVOKED, STRANGER, WEB, Web, clone, facts_of, record
from kenwea_notary import UsageError, _check, _net, check
from kenwea_notary._spec import parse_spec

PYPI = "https://pypi.org/pypi/requests/2.34.2/json"
TGZ = "https://registry.npmjs.org/thing/-/thing-1.2.3.tgz"
BYTES = b"the tarball"
SHA256 = hashlib.sha256(BYTES).hexdigest()
MANIFEST = {"name": "thing", "version": "1.2.3", "dist": {"tarball": TGZ, "integrity": "sha512-" + base64.b64encode(hashlib.sha512(BYTES).digest()).decode()}}
NPM = {"https://registry.npmjs.org/thing/latest": MANIFEST, "https://registry.npmjs.org/thing/1.2.3": MANIFEST, TGZ: BYTES}
QUIET = {"artifactRef": TGZ, "contentSha256": SHA256, "verdict": "approved", "reasonCode": "ran_ok", "level": "quiet"}


class Names(unittest.TestCase):
    def test_a_bare_name_is_pypi_and_npm_needs_its_prefix(self):
        for text, want in {
            "requests": ("PyPI", "requests", "", False),
            "pypi:requests": ("PyPI", "requests", "", False),
            "requests==2.31.0": ("PyPI", "requests", "2.31.0", False),
            "requests@2.31.0": ("PyPI", "requests", "2.31.0", False),
            "requests>=2.31,<3": ("PyPI", "requests", ">=2.31,<3", True),
            "requests==2.*": ("PyPI", "requests", "==2.*", True),
            "zope.interface ~= 6.0": ("PyPI", "zope.interface", "~= 6.0", True),
            "npm:express": ("npm", "express", "", False),
            "npm:express@latest": ("npm", "express", "latest", False),
            "npm:@scope/pkg@1.2.3": ("npm", "@scope/pkg", "1.2.3", False),
            "npm:@scope/pkg": ("npm", "@scope/pkg", "", False),
            "npm:express@^5": ("npm", "express", "^5", True),
            "npm:express@5": ("npm", "express", "5", True),
            "npm:x@>=1 <2": ("npm", "x", ">=1 <2", True),
        }.items():
            s = parse_spec(text)
            self.assertEqual((s.ecosystem, s.name, s.version, s.open), want, text)

    def test_what_cannot_be_read_is_refused_before_anything_is_sent(self):
        with Web([]) as web:
            for text in ("", " ", "@scope/pkg", "a/b", "requests[socks]", "requests; python_version<'3'", "requests==", "requests@latest", "requests>", "-x",
                         "https://x.example/a.whl", "cargo:serde", "clawhub:foo", "npm:", "npm:express@", "npm:../x", "npm:a/b", "npm:x@1/../2", "req\nuests", "requests==1\n2"):
                with self.assertRaises(UsageError, msg=repr(text)):
                    check(text)
            for gates in ("nonsense", ["network", "nope"]):
                with self.assertRaises(UsageError):
                    check("requests", gates)
            with self.assertRaises(UsageError):
                check("requests", url="http://notary.example/mcp/v1")
        self.assertEqual(web.gets + web.asked, [])

    def test_endpoint(self):
        for url in ("https://h.example/mcp/v1", "https://h.example/mcp/v1/", "https://h.example/notary/v1", "https://h.example"):
            self.assertEqual(_check.notary_url(url), "https://h.example/notary/v1")


class PyPI(unittest.TestCase):
    """Real records and PyPI documents, so the signatures here are Kenwea's."""

    def run_check(self, package, answer, web=None, **options):
        with Web([answer], web) as w:
            self.web = w
            return check(package, **options)

    def test_a_name_is_pinned_from_pypi_and_tied_to_the_file_pypi_lists(self):
        r = self.run_check("requests", RECORDS["requests"], fail_on="install-scripts,network,credentials,manual_review")
        self.assertEqual((r.exit_code, r.verified, r.ecosystem, r.version), (0, True, "PyPI", "2.34.2"), r.problem)
        self.assertEqual(self.web.asked, [{"package": "pypi:requests@2.34.2"}])
        self.assertIn("PyPI lists this file for requests 2.34.2 with the sha256 in the signed record; the file itself was not downloaded here", r.compared)
        self.assertEqual(r.facts, facts_of("requests"))

    def test_a_specifier_is_kenweas_choice_and_that_is_said(self):
        r = self.run_check("requests>=2.31,<2.32", RECORDS["requestsSpec"])
        self.assertEqual((r.exit_code, r.version), (0, "2.31.0"), r.problem)
        self.assertEqual(self.web.asked, [{"package": "pypi:requests>=2.31,<2.32"}])
        self.assertIn("Kenwea chose 2.31.0 for >=2.31,<2.32; it fits, and whether a newer one does too was not checked here", r.compared)

    def test_spellings_of_one_version(self):
        for text in ("Requests==2.34.2.0", "requests@v2.34.2", "requests==02.34.02"):
            self.assertEqual(self.run_check(text, RECORDS["requests"]).exit_code, 0, text)

    def test_a_version_outside_the_specifier_is_exit_4(self):
        for text in ("requests<2.0", "requests>=2,!=2.34.*"):
            r = self.run_check(text, RECORDS["requests"])
            self.assertEqual((r.exit_code, r.facts), (4, None), text)
            self.assertIn("does not allow", r.problem)
        r = self.run_check("requests>=2,=<3", RECORDS["requests"])
        self.assertEqual(r.exit_code, 0, r.problem)
        self.assertIn("whether it fits was not checked here", r.compared)

    def test_a_record_that_is_about_something_else_is_exit_4(self):
        doc = clone(WEB[PYPI])
        no_file, other_sha = clone(doc), clone(doc)
        no_file["urls"] = [u for u in doc["urls"] if u["packagetype"] != "bdist_wheel"]
        for u in other_sha["urls"]:
            u["digests"]["sha256"] = "0" * 64
        renamed = clone(RECORDS["sounddevice"])
        renamed["package"]["resolved"] = "pypi:requests@2.34.2"
        for package, answer, web, why in (
            ("requests", RECORDS["sounddevice"], {}, "about pypi:sounddevice@0.5.6, not requests"),
            ("requests==2.31.0", RECORDS["requests"], {}, "about version 2.34.2, not 2.31.0"),
            ("requests", renamed, {}, "does not list"),
            ("requests", RECORDS["requests"], {PYPI: no_file}, "does not list"),
            ("requests", RECORDS["requests"], {PYPI: other_sha}, "publishes sha256 000"),
            ("requests", RECORDS["requests"], {PYPI: 404}, "does not list"),
        ):
            r = self.run_check(package, answer, web, fail_on="rejected")
            self.assertEqual((r.exit_code, r.verified, r.facts), (4, False, None), why)
            self.assertIn(why, r.problem)

    def test_a_registry_that_cannot_be_read_is_exit_3(self):
        for down in (_net.NetError("down"), 503, b"<html>"):
            for url in ("https://pypi.org/pypi/requests/json", PYPI):
                r = self.run_check("requests", RECORDS["requests"], {url: down})
                self.assertEqual((r.exit_code, r.verified), (3, False), r.problem)
        r = self.run_check("express", {})
        self.assertEqual(r.exit_code, 3)
        self.assertIn("write npm:express", r.problem)
        self.assertEqual(self.web.asked, [])

    def test_an_unfinished_import_cannot_pass_a_gate_on_it(self):
        r = self.run_check("sounddevice", RECORDS["sounddevice"], fail_on=["network,credentials"])
        self.assertEqual((r.exit_code, r.verified, len(r.refusals)), (1, True, 2))
        self.assertEqual(self.run_check("sounddevice", RECORDS["sounddevice"], fail_on="install-scripts").exit_code, 0)


class Signature(unittest.TestCase):
    """Records signed by keys of the test, so each part can be wrong on its own."""

    def run_check(self, answer, web=None, package="npm:thing", **options):
        with Web([answer], {**NPM, **(web or {})}, own_keys=True) as w:
            self.web = w
            return check(package, **options)

    def test_a_good_npm_record(self):
        r = self.run_check(record(QUIET), fail_on="rejected")
        self.assertEqual((r.exit_code, r.version, r.key), (0, "1.2.3", f"{ACTIVE.id} (active)"), r.problem)
        self.assertEqual(self.web.asked, [{"artifactRef": TGZ}])
        self.assertIn("was downloaded here and matches its integrity hash and the signed sha256", r.compared)

    def test_a_check_that_did_not_finish_passes_no_gate_on_it(self):
        watched = {"installSteps": ["postinstall"], "observed": {"dns": [], "network": []}, "checker": "2026-12-25.1"}
        for change, code in (({}, 0), ({"level": "unfinished", "reasonCode": "install_step_failed"}, 1), ({"level": "unfinished", "reasonCode": "dependency_unavailable"}, 1)):
            r = self.run_check(record({**QUIET, **watched, **change}), fail_on="network,credentials")
            self.assertEqual((r.exit_code, len(r.refusals)), (code, 2 * code), r.refusals)

    def test_an_unsigned_field_that_contradicts_the_record_is_exit_4(self):
        for name, other in (("level", "nothing_runs"), ("reasonCode", "no_install_steps"), ("installSteps", ["postinstall"])):
            r = self.run_check({**record({"level": "quiet", "installSteps": [], **QUIET}), name: other})
            self.assertEqual((r.exit_code, r.facts), (4, None), name)
            self.assertIn(f"the unsigned {name} differs", r.problem)
        # A record without the field contradicts nothing.
        r = self.run_check({**record({**QUIET, "level": None}), "level": "quiet"})
        self.assertEqual(r.exit_code, 0, r.problem)

    def test_records_that_must_not_be_believed(self):
        good = record(QUIET)
        altered = clone(good)
        altered["signedAttestation"]["payload"] = altered["signedAttestation"]["payload"].replace("quiet", "nice!")
        for name, answer, why in (
            ("altered", altered, "does not match the payload"),
            ("revoked", record(QUIET, REVOKED), "has revoked (it was copied)"),
            ("revoked, unnamed", record({**QUIET, "keyId": None}, REVOKED), "has revoked"),
            ("unpublished key", record(QUIET, STRANGER), "not in the published key list"),
            ("unpublished key, unnamed", record({**QUIET, "keyId": None}, STRANGER), "under any published key"),
            ("claims another's key", record({**QUIET, "keyId": ACTIVE.id}, STRANGER), "does not match the payload"),
            ("no signature", {**good, "signedAttestation": None}, "no signature"),
            ("not base64", {**good, "signedAttestation": {**good["signedAttestation"], "signature": "@@@"}}, "does not match"),
            ("payload not JSON", {**good, "signedAttestation": {"payload": "x", "signature": ""}}, "not a JSON object"),
            ("payload not text", {**good, "signedAttestation": {"payload": "\ud800", "signature": ""}}, "not text"),
            ("other issuer", record({**QUIET, "issuer": "example.org"}), "issuer"),
            ("other address", record({**QUIET, "artifactRef": TGZ + "x"}), "not " + TGZ),
            ("other bytes", record({**QUIET, "contentSha256": "ab" * 32}), "has sha256"),
            ("unsigned verdict", record({**QUIET, "verdict": "rejected"}, verdict="approved"), "unsigned verdict differs"),
            ("unsigned hash", record(QUIET, contentSha256="ab" * 32), "unsigned contentSha256 differs"),
            ("unsigned address", record(QUIET, artifactRef="https://x.example/"), "unsigned artifactRef differs"),
        ):
            r = self.run_check(answer)
            self.assertEqual((r.exit_code, r.verified, r.facts, r.signed), (4, False, None, None), name)
            self.assertIn(why, r.problem, name)

    def test_a_record_from_before_keys_were_named(self):
        self.assertEqual(self.run_check(record({**QUIET, "keyId": None})).exit_code, 0)

    def test_an_entry_cannot_claim_another_keys_id(self):
        fake = {**STRANGER.entry, "keyId": ACTIVE.id}
        r = self.run_check(record({**QUIET, "keyId": ACTIVE.id}, STRANGER), {_check.KEYS_URL: {"keys": [fake, REVOKED.entry]}})
        self.assertEqual(r.exit_code, 4)

    def test_keys_that_cannot_be_read_are_no_answer(self):
        for keys in (_net.NetError("down"), 503, b"", {"keys": []}, {"keys": "x"}, [], {"keys": [None, 1, {"algorithm": "ed25519"}]}):
            r = self.run_check(record(QUIET), {_check.KEYS_URL: keys}, fail_on="rejected")
            self.assertEqual((r.exit_code, r.verified), (3, False), keys)

    def test_the_tarball(self):
        for tarball, code in ((_net.NetError("down"), 3), (503, 3), (404, 3), (_net.TooLarge("big"), 4), (b"other", 4)):
            self.assertEqual(self.run_check(record(QUIET), {TGZ: tarball}).exit_code, code, tarball)
        dist = lambda **d: {"https://registry.npmjs.org/thing/latest": {**MANIFEST, "dist": {"tarball": TGZ, **d}}}
        self.assertEqual(self.run_check(record(QUIET), dist(shasum=hashlib.sha1(BYTES).hexdigest())).exit_code, 0)
        for wrong in ({}, {"shasum": "00"}, {"shasum": "zz"}, {"integrity": "sha512-AAAA"}, {"integrity": "md5-AAAA"},
                      {"integrity": "sha512-AAAA sha1-" + base64.b64encode(hashlib.sha1(BYTES).digest()).decode()}):
            self.assertEqual(self.run_check(record(QUIET), dist(**wrong)).exit_code, 4, wrong)

    def test_an_npm_range(self):
        answer = record(QUIET, package={"resolved": "thing@1.2.3"})
        r = self.run_check(answer, package="npm:thing@^1")
        self.assertEqual((r.exit_code, r.version), (0, "1.2.3"), r.problem)
        self.assertEqual(self.web.asked, [{"package": "thing@^1"}])
        self.assertIn("Kenwea chose 1.2.3 for ^1", r.compared)
        for resolved, code in (("other@1.2.3", 4), ("thing@latest", 4), ("thing", 4), (None, 3), ("thing@9.9.9", 3)):
            answer["package"]["resolved"] = resolved
            self.assertEqual(self.run_check(answer, package="npm:thing@^1").exit_code, code, resolved)


class NoAnswer(unittest.TestCase):
    def run_check(self, answers, **options):
        said = []
        with Web(answers, NPM, own_keys=True) as w:
            r = check("npm:thing", progress=said.append, **options)
        return r, w, said

    def test_a_running_check_is_asked_again_until_it_is_done(self):
        running = {"checked": False, "reasonCode": "check_running"}
        r, w, said = self.run_check([running, running, record(QUIET)])
        self.assertEqual((r.exit_code, len(w.asked)), (0, 3), r.problem)
        self.assertEqual(sum("still running" in s for s in said), 2)

    def test_a_check_that_never_ends_is_given_up_on(self):
        with mock.patch.object(_check, "_MAX_WAIT", -1):
            r, w, _ = self.run_check([{"checked": False, "reasonCode": "check_running"}])
        self.assertEqual((r.exit_code, len(w.asked)), (3, 1))

    def test_a_busy_runner_is_asked_once_more(self):
        busy = {"checked": True, "reasonCode": "runner_busy"}
        self.assertEqual(self.run_check([busy, record(QUIET)])[0].exit_code, 0)
        r, w, _ = self.run_check([busy, busy])
        self.assertEqual((r.exit_code, len(w.asked)), (3, 2))

    def test_no_answer_is_never_0(self):
        for answer in (
            {"error": "rate_limited", "detail": "resets in 60 seconds"},
            {"checked": False, "reasonCode": "package_unresolved", "reason": "sdist_only", "detail": "ships no wheel"},
            {"checked": False, "reason": "http_404"},
            {"checked": False, "reasonCode": "scan_not_finished"},
            {},
            _net.NetError("timed out"), 429, 500, 200, b"<html>", b"[1]", b'"x"', b"null", b"[" * 100000,
            {"raw": {"error": {"message": "bad", "data": {"detail": "worse"}}}},
            {"raw": {"error": "text"}}, {"raw": {"result": []}}, {"raw": {"result": {}}}, {"raw": {"result": {"content": "x"}}},
            {"raw": {"result": {"content": [{"text": "[]"}]}}}, {"raw": {"result": {"content": [{"text": "{"}]}}}, {"raw": {"result": {"content": [{"text": 5}]}}},
            {"checked": "yes"},
        ):
            for options in ({}, {"fail_on": "rejected"}):
                r, _, _ = self.run_check([answer], **options)
                self.assertEqual((r.exit_code, r.verified), (3, False), answer)
                self.assertTrue(r.problem)
        self.assertIn("rate_limited: resets in 60 seconds", self.run_check([{"error": "rate_limited", "detail": "resets in 60 seconds"}])[0].problem)

    def test_a_failure_of_the_platform_is_asked_once_and_said(self):
        for detail in ("8 checks are already waiting; nothing was started, try again in a few minutes",
                       "the platform had an internal error, so there is no result; correlation id corr_AbC-12_x"):
            for options in ({}, {"fail_on": "rejected"}):
                r, w, _ = self.run_check([{"error": "platform_api_unavailable", "detail": detail}], **options)
                self.assertEqual((r.exit_code, len(w.asked)), (3, 1))
                self.assertIn(f"platform_api_unavailable: {detail}", r.problem)

    def test_checked_without_a_record_is_unverified(self):
        for answer in ({"checked": True}, {"checked": True, "signedAttestation": []}):
            self.assertEqual(self.run_check([answer])[0].exit_code, 4)


if __name__ == "__main__":
    unittest.main()
