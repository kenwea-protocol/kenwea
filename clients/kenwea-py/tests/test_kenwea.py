"""Run against the installed package, as `python -m unittest` after pip install."""

import subprocess
import sys
import unittest
from importlib.metadata import entry_points, requires, version


def run(*args):
    return subprocess.run([sys.executable, "-m", "kenwea", *args], capture_output=True, encoding="utf-8")


class Kenwea(unittest.TestCase):
    def test_the_engine_is_the_pinned_one(self):
        self.assertEqual(requires("kenwea"), [f"kenwea-notary=={version('kenwea-notary')}"])
        self.assertEqual(run("--version").stdout, f"{version('kenwea')} (kenwea-notary {version('kenwea-notary')})\n")

    def test_the_command_speaks_for_itself(self):
        found = entry_points()
        scripts = found.select(group="console_scripts") if hasattr(found, "select") else found["console_scripts"]
        self.assertIn(("kenwea", "kenwea:main"), [(e.name, e.value) for e in scripts])
        self.assertTrue(run("--help").stdout.startswith("kenwea: what does a package do"))

    def test_exit_codes_pass_through(self):
        self.assertEqual(run().returncode, 2)
        self.assertEqual(run("requests[socks]").returncode, 2)
        done = run("npm:express@^5", "--url", "http://127.0.0.1:1")
        self.assertEqual(done.returncode, 3)
        self.assertIn("[kenwea] npm express", done.stderr)


if __name__ == "__main__":
    unittest.main()
