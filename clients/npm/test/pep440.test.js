// The rules were compared with Python's packaging library (26.4) over some
// 130,000 pairs when this was written; these are the cases that differ in kind.
import assert from "node:assert/strict";
import test from "node:test";

import { allows, sameVersion } from "../src/pep440.js";
import { readResolved } from "../src/spec.js";

test("one release, several spellings", () => {
  for (const [a, b] of [
    ["2024.07.04", "2024.7.4"], ["1.0-1", "1.0.post1"], ["1.0a", "1.0a0"], ["1.0.dev", "1.0.dev0"], ["0!1.0", "1.0"], ["1.0-r1", "1.0.post1"],
    ["1", "1.0.0"], ["v1.0", "1.0"], ["1.0-Alpha.1", "1.0a1"], ["1.0c1", "1.0rc1"], ["1.0preview", "1.0rc0"], ["1.0+A-1", "1.0+a.1"], ["not a version", "Not A Version"],
  ]) {
    assert.ok(sameVersion(a, b), `${a} = ${b}`);
    assert.equal(readResolved({ kind: "pypi", name: "x", version: a, spec: "" }, `pypi:x@${b}`).ok, true, a);
  }
  for (const [a, b] of [["1.0+c1", "1.0+rc1"], ["1.0", "1.0.post0"], ["1.0", "1.0rc0"], ["1.0", "1!1.0"], ["1.0", "1.0+a"], ["1.10", "1.1"], ["1.0.dev0", "1.0a0"], ["1.0", "x"]]) {
    assert.ok(!sameVersion(a, b), `${a} is not ${b}`);
    assert.equal(readResolved({ kind: "pypi", name: "x", version: a, spec: "" }, `pypi:x@${b}`).ok, false, a);
  }
});

test("what a specifier allows", () => {
  for (const [version, specifier, want] of /** @type {Array<[string, string, boolean|null]>} */ ([
    ["2.34.2", "<2.0", false], ["2.34.2", ">=2.31,<3", true], ["2.34.2", ">= 2.31, != 2.34.*", false], ["2.34.2", "~=2.31", true], ["3.0", "~=2.31", false], ["2.32", "~=2.31.0", false],
    ["1.0rc1", "<1.0", false], ["1.0rc1", "<1.0.post1", true], ["1.0.post1", ">1.0", false], ["1.0.1", ">1.0", true], ["1", "==1.0.*", true], ["1.0+x", "==1.0", true], ["1.0", "===1.0.0", false],
    ["1.0", "=<2", null], ["1.0", "", null], ["1.0", ">=1.*", null], ["1.0", "~=1", null], ["x", ">=1", null], ["1.0", ">=x,<0.5", false],
  ])) assert.equal(allows(version, specifier), want, `${version} ${specifier}`);
});

test("a version outside the specifier is not what was asked for; what was not checked is said", () => {
  const py = (/** @type {string} */ version) => /** @type {any} */ (readResolved({ kind: "pypi", name: "requests", version, spec: "" }, "pypi:requests@2.34.2"));
  assert.match(py("<2.0").error, /version 2\.34\.2, which <2\.0 does not allow/);
  assert.match(py(">=2.31").chosen, /it fits, and whether a newer one does too was not checked here/);
  assert.match(py(">=2.31,~=2").chosen, /whether it fits was not checked here/);
  const npm = /** @type {any} */ (readResolved({ kind: "range", name: "x", version: "^5", spec: "" }, "x@4.0.0"));
  assert.match(npm.chosen, /whether it fits was not checked here/);
});
