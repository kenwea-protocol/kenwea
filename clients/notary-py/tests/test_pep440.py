"""How versions are read; the answers are those of the packaging library (26.4)."""

import unittest

from kenwea_notary._pep440 import allows, same_version

try:
    from packaging.specifiers import SpecifierSet
    from packaging.version import Version
except ImportError:  # it is not needed to run the tests, and compares more when present
    Version = None

SAME = [
    ("2024.07.04", "2024.7.4"), ("1.0-1", "1.0.post1"), ("1.0a", "1.0a0"), ("1.0.dev", "1.0.dev0"), ("0!1.0", "1.0"), ("1.0-r1", "1.0.post1"),
    ("1", "1.0.0"), ("v1.0", "1.0"), ("1.0-Alpha.1", "1.0a1"), ("1.0c1", "1.0rc1"), ("1.0+A-1", "1.0+a.1"),
]
OTHER = [("1.0+c1", "1.0+rc1"), ("1.0", "1.0.post0"), ("1.0", "1.0rc0"), ("1.0", "1!1.0"), ("1.0", "1.0+a"), ("1.10", "1.1"), ("1.0.dev0", "1.0a0")]
ALLOWS = [
    ("2.34.2", "<2.0", False), ("2.34.2", ">=2.31,<3", True), ("2.34.2", ">=2.31,!=2.34.*", False), ("2.34.2", "~=2.31", True), ("3.0", "~=2.31", False), ("2.32", "~=2.31.0", False),
    ("1.0rc1", "<1.0", False), ("1.0rc1", "<1.0.post1", True), ("1.0.post1", ">1.0", False), ("1.0.1", ">1.0", True), ("1", "==1.0.*", True), ("1.0+x", "==1.0", True),
]


class Versions(unittest.TestCase):
    def test_spellings(self):
        for pairs, want in ((SAME, True), (OTHER, False)):
            for a, b in pairs:
                self.assertEqual(same_version(a, b), want, (a, b))
                if Version:
                    self.assertEqual(Version(a) == Version(b), want, (a, b))
        self.assertTrue(same_version("not a version", "Not A Version"))
        self.assertFalse(same_version("1.0", "x"))

    def test_specifiers(self):
        for version, specifier, want in ALLOWS:
            self.assertIs(allows(version, specifier), want, (version, specifier))
            if Version:
                self.assertEqual(SpecifierSet(specifier).contains(version, prereleases=True), want, (version, specifier))
        for version, specifier in (("1.0", "=<2"), ("1.0", ""), ("1.0", ">=1.*"), ("1.0", "~=1"), ("x", ">=1")):
            self.assertIsNone(allows(version, specifier), (version, specifier))
        self.assertIs(allows("1.0", ">=x,<0.5"), False)


if __name__ == "__main__":
    unittest.main()
