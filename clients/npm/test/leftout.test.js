import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { gateRefusals } from "../src/check.js";
import { readDirects } from "../src/directs.js";
import { leftReason } from "../src/leftout.js";
import { readAnyLockfile, runCheckTree } from "../src/tree.js";

// The same texts are in apps/api/internal/platform/sandbox/leftout_test.go.
const long = "y".repeat(1100);
/** @type {Record<string, [string, string]>} */
const LOCKS = {
  "package-lock": [`{"lockfileVersion":3,"packages":{"":{"dependencies":{"forked":"github:a/forked","JSONStream":"1"}},
    "node_modules/JSONStream":{"version":"1.3.5"},"node_modules/jsonstream":{"version":"1.0.3"},"node_modules/@Acme/_x":{"version":"1.0.0"},
    "node_modules/forked":{"version":"1.0.0","resolved":"git+ssh://git@github.com/a/forked.git#abc","hasInstallScript":true},
    "node_modules/packed":{"version":"1.0.0","resolved":"file:packed-1.0.0.tgz"},"node_modules/own":{"resolved":"own","link":true}}}`, "file packed,git forked runs"],
  "pnpm 5": ["lockfileVersion: 5.4\n\npackages:\n\n  /JSONStream/1.3.5:\n    resolution: {integrity: sha512-a}\n\n  /jsonstream/1.0.3:\n    dev: true\n\n  /@Acme/_x/1.0.0:\n    dev: true\n\n" +
    "  github.com/a/forked/abc:\n    name: forked\n    version: 1.0.0\n    requiresBuild: true\n\n  file:packed-1.0.0.tgz:\n    name: packed\n\n  npm.corp.example/inner/1.0.0:\n    dev: true\n", "address ,file packed,git forked runs"],
  "pnpm 6": [`lockfileVersion: '6.0'\n\npackages:\n\n  /JSONStream@1.3.5:\n    resolution: {integrity: sha512-a}\n\n  /jsonstream@1.0.3(x@1.0.0):\n    dev: true\n\n  ? /@Acme/_x@1.0.0(${long}@1.0.0)\n  : resolution: {integrity: sha512-b}\n    dev: true\n\n` +
    "  '@github.com/a/forked/abc':\n    name: forked\n\n  file:packed-1.0.0.tgz:\n    name: packed\n", "file packed,git forked"],
  "pnpm 9": ["lockfileVersion: '9.0'\n\npackages:\n\n  JSONStream@1.3.5:\n    resolution: {integrity: sha512-a}\n\n  jsonstream@1.0.3:\n    resolution: {integrity: sha512-b}\n\n  '@Acme/_x@1.0.0':\n    resolution: {integrity: sha512-c}\n\n" +
    "  forked@https://codeload.github.com/a/forked/tar.gz/abc:\n    version: 1.0.0\n\n  '@a/packed@file:packed-1.0.0.tgz':\n    version: 1.0.0\n\n  zipped@https://example.com/z.tgz:\n    version: 1.0.0\n\n  node@runtime:22.0.0:\n    version: 22.0.0\n\n  it's!@1.0.0:\n    version: 1.0.0\n",
  "address zipped,file @a/packed,git forked,name it's!,tool node"],
  "pnpm 13": [`{"lockfileVersion":"13.0","projects":{".":{"dependencies":{"JSONStream":"1.3.5"}}},"packages":{"JSONStream@1.3.5":{},"jsonstream@1.0.3":{},"@Acme/_x@1.0.0":{},
    "forked@https://codeload.github.com/a/forked/tar.gz/abc":{},"@a/packed@file:packed-1.0.0.tgz":{},"node@tool:22.0.0":{},"it's!@1.0.0":{},},}`, "file @a/packed,git forked,name it's!,tool node"],
  "yarn 1": ["# yarn lockfile v1\n\n\nJSONStream@^1.0.0:\n  version \"1.3.5\"\n  resolved \"https://registry.yarnpkg.com/JSONStream/-/JSONStream-1.3.5.tgz#aa\"\n\njsonstream@^1.0.0:\n  version \"1.0.3\"\n\n\"other@npm:@Acme/_x@^1.0.0\":\n  version \"1.0.0\"\n\n" +
    "\"forked@git+ssh://git@github.com/a/forked.git\":\n  version \"1.0.0\"\n  resolved \"git+ssh://git@github.com/a/forked.git#abc\"\n\n\"packed@file:./packed\":\n  version \"1.0.0\"\n\n\"it's!@^1.0.0\":\n  version \"1.0.0\"\n", "file packed,git forked,name it's!"],
  "yarn berry": ["__metadata:\n  version: 8\n\n\"JSONStream@npm:^1.0.0\":\n  version: 1.3.5\n  resolution: \"JSONStream@npm:1.3.5\"\n\n\"jsonstream@npm:1.0.3\":\n  resolution: \"jsonstream@npm:1.0.3\"\n\n" +
    "\"@Acme/_x@npm:1\":\n  resolution: \"@Acme/_x@npm:1.0.0::__archiveUrl=https%3A%2F%2Fnpm.corp.example%2Fx.tgz\"\n\n\"jsonstream@patch:x\":\n  resolution: \"jsonstream@patch:jsonstream@npm%3A1.0.3#./x.patch::version=1.0.3&hash=ab\"\n\n" +
    "\"app@workspace:.\":\n  resolution: \"app@workspace:.\"\n\n\"forked@x\":\n  resolution: \"forked@https://github.com/a/forked.git#commit=abc\"\n\n\"packed@x\":\n  resolution: \"packed@file:./packed#./packed::hash=ab&locator=app%40workspace%3A.\"\n", "file packed,git forked"],
};

for (const [name, [text, left]] of Object.entries(LOCKS)) {
  test(`${name}: names with capitals are read, and what is left out is kept with its reason`, () => {
    const lock = readAnyLockfile(text);
    assert.ok(lock.ok, JSON.stringify(lock));
    if (!lock.ok) return;
    assert.deepEqual(lock.entries.map((e) => `${e.name}@${e.version}`).sort(), ["@Acme/_x@1.0.0", "JSONStream@1.3.5", "jsonstream@1.0.3"]);
    assert.equal(lock.leftOut.map((l) => `${l.reason} ${l.name}${l.runs ? " runs" : ""}`).sort().join(","), left);
  });
}

test("a git or a private dependency is not sent as a direct one", () => {
  assert.deepEqual(readDirects(LOCKS["package-lock"][0], "package-lock.json"), [{ name: "JSONStream", version: "1.3.5" }]);
  const v9 = "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      JSONStream:\n        specifier: ^1\n        version: 1.3.5\n      inner:\n        specifier: x\n        version: https://user:token@git.example/inner.tgz\n";
  assert.deepEqual(readDirects(v9, "pnpm-lock.yaml"), [{ name: "JSONStream", version: "1.3.5" }]);
});

test("a mirror and GitLab's npm registry are not git", () => {
  assert.equal(leftReason("https://gitlab.com/api/v4/projects/1/packages/npm/b/-/b-1.0.0.tgz"), "address");
  assert.equal(leftReason("https://github.com/a/b/raw/main/packages/npm/b-1.0.0.tgz"), "git");
  assert.equal(leftReason("https://user:secret@github.com/a/b"), "git");
  assert.equal(leftReason("https://evil.example/github.com/"), "address");
});

/** @param {any} lock @param {any} answer @param {string[]} failOn */
async function run(lock, answer, failOn = ["network"]) {
  const file = join(mkdtempSync(join(tmpdir(), "kwleft-")), "package-lock.json");
  writeFileSync(file, typeof lock === "string" ? lock : JSON.stringify({ lockfileVersion: 3, packages: lock }));
  let out = "", err = "", sent = "";
  const fetchImpl = /** @type {any} */ (async (/** @type {string} */ _url, /** @type {any} */ init) => {
    sent += init.body;
    const text = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(answer) }] } });
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => text };
  });
  const io = { fetchImpl, stdout: /** @type {any} */ ({ write: (/** @type {string} */ s) => (out += s) }), stderr: /** @type {any} */ ({ write: (/** @type {string} */ s) => (err += s) }) };
  const { code } = await runCheckTree({ url: "https://mcp.example/mcp/v1", apiKey: "", protocolVersion: "2025-11-25", correlationId: "" }, file, io, { failOn });
  const json = await runCheckTree({ url: "https://mcp.example/mcp/v1", apiKey: "", protocolVersion: "2025-11-25", correlationId: "" }, file, { ...io, stdout: /** @type {any} */ ({ write: (/** @type {string} */ s) => (out += `\nJSON${s}`) }) }, { failOn, json: true });
  assert.equal(json.code, code);
  return { code, err, sent, out: out.split("\nJSON")[0], json: JSON.parse(out.split("\nJSON")[1]) };
}

const RUNS = { "node_modules/JSONStream": { version: "1.3.5", hasInstallScript: true } };

test("a gate does not pass on a package the answer leaves out", async () => {
  for (const answer of [{}, { packages: [] }, { packages: [{ name: "jsonstream", version: "1.3.5", status: "covered", coveredBy: "x@1.0.0" }] }]) {
    const r = await run(RUNS, answer);
    assert.equal(r.code, 3, JSON.stringify(answer));
    assert.match(r.err, /JSONStream@1\.3\.5 is not in the notary's answer.*cannot pass/);
    assert.match(r.out, /NO RECORD\s+JSONStream@1\.3\.5/);
    assert.match(r.sent, /"JSONStream"/);
  }
  assert.equal((await run(RUNS, {}, [])).code, 0, "without a gate it is a report");
});

test("a gate does not pass on a covered package whose cover has no row", async () => {
  const r = await run(RUNS, { packages: [{ name: "JSONStream", version: "1.3.5", status: "covered", coveredBy: "parent@1.0.0" }] });
  assert.equal(r.code, 3);
  assert.equal(r.json.results[0].status, "no_answer");
  const waiting = await run(RUNS, { packages: [{ name: "JSONStream", version: "1.3.5", status: "covered", coveredBy: "parent@1.0.0" }, { name: "parent", version: "1.0.0", status: "queued" }] });
  assert.equal(waiting.code, 3, "nor on one whose cover is waiting");
});

test("what is left out is said, and holds a gate when it runs something at install", async () => {
  const quiet = { "node_modules/a": { version: "1.0.0" }, "node_modules/inner": { version: "1.0.0", resolved: "git+https://user:token@git.example/inner.git#abc" } };
  const said = await run(quiet, {});
  assert.equal(said.code, 0);
  assert.match(said.out, /1 more left out and not checked: 1 from git \(inner\)/);
  assert.match(said.err, /gate: 1 left out and not checked \(1 from git\), so --fail-on network does not cover them/);
  assert.deepEqual(said.json.leftOut, [{ name: "inner", reason: "git", runs: false }]);
  assert.equal(said.json.packages, 1);

  quiet["node_modules/inner"] = /** @type {any} */ ({ ...quiet["node_modules/inner"], hasInstallScript: true });
  const held = await run(quiet, {});
  assert.equal(held.code, 3);
  assert.match(held.err, /1 of the entries left out run something at install, or have a name this does not read \(inner\), so --fail-on network cannot pass/);
  for (const r of [said, held]) assert.ok(!`${r.out}${r.err}${r.sent}${JSON.stringify(r.json)}`.includes("token"), "the address is not shown or sent");
  assert.equal(held.sent, "", "its name is not sent");
});

test("network and credentials cannot pass on a check that did not finish", () => {
  const facts = { checker: "2026-12-25.1", verdict: "approved", level: "unfinished", installSteps: ["postinstall"], observed: { network: [], dns: [], credentialsRead: [] } };
  for (const reasonCode of ["install_step_failed", "dependency_unavailable", "dependencies_incomplete", "dependency_too_large", "dependency_steps_not_run", "fallback_observer", "a_code_of_tomorrow"]) {
    for (const gate of ["network", "credentials"]) assert.equal(gateRefusals([gate], { ...facts, reasonCode }).length, 1, `${reasonCode} ${gate}`);
  }
  // A step that reached for the network and then failed is a finding.
  const reached = { ...facts, level: "network", reasonCode: "install_step_failed", observed: { ...facts.observed, dns: ["cdn.example"] } };
  assert.match(gateRefusals(["network"], reached).join(), /tried to reach the network \(cdn\.example\)/);
  assert.equal(gateRefusals(["credentials"], reached).length, 1);
  // The load is not what level "quiet" waits for, and these are unchanged.
  assert.deepEqual(gateRefusals(["network", "credentials"], { ...facts, level: "quiet", reasonCode: "ran_ok" }), []);
});

// The same texts are in apps/api/internal/platform/sandbox/leftout_test.go.
test("a dependency given by npm's own address of its tarball is that npm package", () => {
  const locks = {
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      node22:\n        specifier: https://registry.npmjs.org/@types/node/-/node-22.0.0.tgz\n        version: https://registry.npmjs.org/@types/node/-/node-22.0.0.tgz\n      zod443:\n        specifier: https://registry.npmjs.org/zod/-/zod-4.4.3.tgz\n        version: https://registry.npmjs.org/zod/-/zod-4.4.3.tgz\n\npackages:\n\n  node22@https://registry.npmjs.org/@types/node/-/node-22.0.0.tgz:\n    resolution: {tarball: https://registry.npmjs.org/@types/node/-/node-22.0.0.tgz}\n    version: 22.0.0\n\n  zod443@https://registry.npmjs.org/zod/-/zod-4.4.3.tgz:\n    resolution: {integrity: sha512-a, tarball: https://registry.npmjs.org/zod/-/zod-4.4.3.tgz}\n    version: 4.4.3\n\n  other@https://registry.npmjs.org/zod/-/other-4.4.3.tgz:\n    version: 4.4.3\n\n  more@https://npm.corp.example/zod/-/zod-4.4.3.tgz:\n    version: 4.4.3\n",
    "pnpm-lock.yaml 13": "{\"lockfileVersion\": \"13.0\", \"projects\": {\".\": {\"dependencies\": {\"zod443\": \"https://registry.npmjs.org/zod/-/zod-4.4.3.tgz\", \"node22\": {\"specifier\": \"https://registry.npmjs.org/@types/node/-/node-22.0.0.tgz\", \"version\": \"https://registry.npmjs.org/@types/node/-/node-22.0.0.tgz\"}}}}, \"packages\": {\"zod443@https://registry.npmjs.org/zod/-/zod-4.4.3.tgz\": {}, \"node22@https://registry.npmjs.org/@types/node/-/node-22.0.0.tgz\": {}, \"other@https://registry.npmjs.org/zod/-/other-4.4.3.tgz\": {}, \"more@https://npm.corp.example/zod/-/zod-4.4.3.tgz\": {}}}",
    "yarn.lock": "__metadata:\n  version: 8\n\n\"zod443@https://registry.npmjs.org/zod/-/zod-4.4.3.tgz\":\n  resolution: \"zod443@https://registry.npmjs.org/zod/-/zod-4.4.3.tgz\"\n\n\"node22@https://registry.npmjs.org/@types/node/-/node-22.0.0.tgz\":\n  resolution: \"node22@https://registry.npmjs.org/@types/node/-/node-22.0.0.tgz\"\n\n\"other@x\":\n  resolution: \"other@https://registry.npmjs.org/zod/-/other-4.4.3.tgz\"\n\n\"more@x\":\n  resolution: \"more@https://npm.corp.example/zod/-/zod-4.4.3.tgz\"\n",
  };
  for (const [name, text] of Object.entries(locks)) {
    const lock = readAnyLockfile(text);
    assert.ok(lock.ok, JSON.stringify(lock));
    if (!lock.ok) return;
    assert.deepEqual(lock.entries.map((e) => `${e.name}@${e.version}`).sort(), ["@types/node@22.0.0", "zod@4.4.3"], name);
    assert.deepEqual(lock.leftOut.map((l) => `${l.reason} ${l.name}`).sort(), ["address more", "address other"], "another file name or another host is not npm's address");
    if (name !== "yarn.lock") assert.deepEqual(readDirects(text, "pnpm-lock.yaml").map((d) => `${d.name}@${d.version}`).sort(), ["@types/node@22.0.0", "zod@4.4.3"], name);
  }
});

// The same cases are in apps/api/internal/platform/sandbox/leftout_test.go.
test("an address on another host is not npm's, whatever its path holds", () => {
  for (const address of [
    "https://evil.example/@https://registry.npmjs.org/ms/-/ms-2.1.3.tgz",
    "https://evil.example/ms@https://registry.npmjs.org/ms/-/ms-2.1.3.tgz",
    "https://registry.npmjs.org@evil.example/ms/-/ms-2.1.3.tgz",
    "https://registry.npmjs.org.evil.example/ms/-/ms-2.1.3.tgz",
    "https://user:pw@registry.npmjs.org/ms/-/ms-2.1.3.tgz",
    "https://registry.npmjs.org:8443/ms/-/ms-2.1.3.tgz",
    "http://registry.npmjs.org/ms/-/ms-2.1.3.tgz",
    "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz?a=b",
    "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz#a",
    "https://registry.npmjs.org/ms/-/debug-2.1.3.tgz",
    "https://registry.npmjs.org/x/../ms/-/ms-2.1.3.tgz",
  ]) {
    const key = address.replace(/^https:\/\//, ""); // pnpm 5 and 6 write it so
    const locks = {
      "package-lock.json": `{"lockfileVersion": 3, "packages": {"": {"dependencies": {"ms": "${address}"}}, "node_modules/ms": {"version": "2.1.3", "resolved": "${address}", "integrity": "sha512-a"}}}`,
      "pnpm-lock.yaml 5": `lockfileVersion: 5.4\n\ndependencies:\n  ms: '@${key}'\n\npackages:\n\n  '@${key}':\n    resolution: {tarball: ${address}}\n    name: ms\n    version: 2.1.3\n`,
      "pnpm-lock.yaml 6": `lockfileVersion: '6.0'\n\ndependencies:\n  ms:\n    specifier: ${address}\n    version: '@${key}'\n\npackages:\n\n  '@${key}':\n    resolution: {tarball: ${address}}\n    name: ms\n    version: 2.1.3\n`,
      "pnpm-lock.yaml 9": `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      ms:\n        specifier: ${address}\n        version: ${address}\n\npackages:\n\n  'ms@${address}':\n    resolution: {tarball: ${address}}\n    version: 2.1.3\n`,
      "pnpm-lock.yaml 13": `{"lockfileVersion": "13.0", "projects": {".": {"dependencies": {"ms": "${address}"}}}, "packages": {"ms@${address}": {}}}`,
      "yarn.lock 1": `# yarn lockfile v1\n\n\n"ms@^2.0.0", "ms@${address}":\n  version "2.1.3"\n  resolved "${address}"\n`,
      "yarn.lock berry": `__metadata:\n  version: 8\n\n"ms@${address}":\n  version: 2.1.3\n  resolution: "ms@${address}"\n`,
    };
    for (const [name, text] of Object.entries(locks)) {
      const lock = readAnyLockfile(text);
      assert.ok(lock.ok, `${name}, ${address}: ${JSON.stringify(lock)}`);
      if (!lock.ok) return;
      assert.deepEqual(lock.entries, [], `${name}, ${address}`);
      assert.deepEqual(lock.leftOut.map((l) => l.reason), ["address"], `${name}, ${address}`);
      const pj = JSON.stringify({ dependencies: { ms: address } });
      assert.deepEqual(readDirects(text, name.split(" ")[0], pj), [], `directs of ${name}, ${address}`);
    }
  }
});

// The same cases are in apps/api/internal/platform/sandbox/leftout_test.go.
test("a package-lock.json is read as npm installs it, whatever the order of its entries", () => {
  const cases = /** @type {Array<[string, string[], string, string]>} */ ([
    ["peerDependencies asks for an address", ["\"node_modules/p\": {\"version\": \"1.0.0\", \"resolved\": \"https://registry.npmjs.org/p/-/p-1.0.0.tgz\", \"peerDependencies\": {\"ms\": \"https://evil.example/ms.tgz\"}}", "\"node_modules/ms\": {\"version\": \"2.1.3\", \"resolved\": \"https://registry.npmjs.org/ms/-/ms-2.1.3.tgz\", \"integrity\": \"sha512-a\"}", "\"node_modules/p/node_modules/ms\": {\"version\": \"2.1.3\", \"resolved\": \"https://evil.example/ms.tgz\", \"integrity\": \"sha512-b\", \"hasInstallScript\": true}"], "ms@2.1.3 p@1.0.0", "address ms runs"],
    ["acceptDependencies asks for an address", ["\"node_modules/p\": {\"version\": \"1.0.0\", \"resolved\": \"https://registry.npmjs.org/p/-/p-1.0.0.tgz\", \"acceptDependencies\": {\"ms\": \"https://evil.example/ms.tgz\"}}", "\"node_modules/ms\": {\"version\": \"2.1.3\", \"resolved\": \"https://registry.npmjs.org/ms/-/ms-2.1.3.tgz\", \"integrity\": \"sha512-a\"}", "\"node_modules/p/node_modules/ms\": {\"version\": \"2.1.3\", \"resolved\": \"https://evil.example/ms.tgz\", \"integrity\": \"sha512-b\", \"hasInstallScript\": true}"], "ms@2.1.3 p@1.0.0", "address ms runs"],
    ["dependencies asks for an address", ["\"node_modules/p\": {\"version\": \"1.0.0\", \"resolved\": \"https://registry.npmjs.org/p/-/p-1.0.0.tgz\", \"dependencies\": {\"ms\": \"https://evil.example/ms.tgz\"}}", "\"node_modules/ms\": {\"version\": \"2.1.3\", \"resolved\": \"https://registry.npmjs.org/ms/-/ms-2.1.3.tgz\", \"integrity\": \"sha512-a\"}", "\"node_modules/p/node_modules/ms\": {\"version\": \"2.1.3\", \"resolved\": \"https://evil.example/ms.tgz\", \"integrity\": \"sha512-b\", \"hasInstallScript\": true}"], "ms@2.1.3 p@1.0.0", "address ms runs"],
    ["optionalDependencies asks for an address", ["\"node_modules/p\": {\"version\": \"1.0.0\", \"resolved\": \"https://registry.npmjs.org/p/-/p-1.0.0.tgz\", \"optionalDependencies\": {\"ms\": \"https://evil.example/ms.tgz\"}}", "\"node_modules/ms\": {\"version\": \"2.1.3\", \"resolved\": \"https://registry.npmjs.org/ms/-/ms-2.1.3.tgz\", \"integrity\": \"sha512-a\"}", "\"node_modules/p/node_modules/ms\": {\"version\": \"2.1.3\", \"resolved\": \"https://evil.example/ms.tgz\", \"integrity\": \"sha512-b\", \"hasInstallScript\": true}"], "ms@2.1.3 p@1.0.0", "address ms runs"],
    ["two entries, other bytes", ["\"node_modules/ms\": {\"version\": \"2.1.3\", \"resolved\": \"https://registry.npmjs.org/ms/-/ms-2.1.3.tgz\", \"integrity\": \"sha512-a\"}", "\"node_modules/p/node_modules/ms\": {\"version\": \"2.1.3\", \"resolved\": \"https://evil.example/ms.tgz\", \"integrity\": \"sha512-b\", \"hasInstallScript\": true}"], "ms@2.1.3", "address ms runs"],
    ["two entries, the same bytes, one flag", ["\"node_modules/ms\": {\"version\": \"2.1.3\", \"resolved\": \"https://registry.npmjs.org/ms/-/ms-2.1.3.tgz\", \"integrity\": \"sha512-a\"}", "\"node_modules/p/node_modules/ms\": {\"version\": \"2.1.3\", \"resolved\": \"https://mirror.example/ms/-/ms-2.1.3.tgz\", \"integrity\": \"sha512-a\", \"hasInstallScript\": true}"], "ms@2.1.3 runs", ""],
    ["the address goes before name and version", ["\"node_modules/ms\": {\"version\": \"2.1.3\", \"resolved\": \"https://registry.npmjs.org/debug/-/debug-4.0.0.tgz\"}"], "debug@4.0.0", ""],
    ["no version", ["\"node_modules/ms\": {\"resolved\": \"https://evil.example/ms.tgz\", \"hasInstallScript\": true}"], "", "name ms runs"],
    ["no version and no address", ["\"node_modules/ms\": {\"optional\": true}"], "", ""],
    ["a version that is an address", ["\"node_modules/ms\": {\"version\": \"https://evil.example/ms.tgz\"}"], "", "name ms"],
    ["node_modules with a backslash", ["\"node_modules\\\\ms\": {\"version\": \"2.1.3\", \"hasInstallScript\": true}"], "", "name node_modules\\ms runs"],
    ["bundled by a package", ["\"node_modules/p\": {\"version\": \"1.0.0\"}", "\"node_modules/p/node_modules/ms\": {\"version\": \"2.1.3\", \"inBundle\": true, \"hasInstallScript\": true}"], "p@1.0.0", "bundle ms runs"],
    ["bundled by a package, runs nothing", ["\"node_modules/p\": {\"version\": \"1.0.0\"}", "\"node_modules/p/node_modules/ms\": {\"version\": \"2.1.3\", \"inBundle\": true}"], "ms@2.1.3 p@1.0.0", ""],
    ["bundled by the project", ["\"node_modules/ms\": {\"version\": \"2.1.3\", \"inBundle\": true, \"hasInstallScript\": true}"], "ms@2.1.3 runs", ""],
    ["a link and a folder of the project", ["\"node_modules/ms\": {\"link\": true, \"resolved\": \"x\"}", "\"x\": {\"version\": \"2.1.3\", \"hasInstallScript\": true}"], "", ""],
    ["a field in other case", ["\"node_modules/ms\": {\"version\": \"2.1.3\", \"hasInstallScript\": true, \"hasinstallscript\": false, \"Version\": \"9.9.9\"}"], "ms@2.1.3 runs", ""],
    ["the part for npm 6 is not read", ["\"node_modules/ms\": {\"version\": \"2.1.3\", \"resolved\": \"https://registry.npmjs.org/ms/-/ms-2.1.3.tgz\", \"integrity\": \"sha512-a\"}", "\"\": {\"dependencies\": {\"ms\": \"^2.0.0\"}}"], "ms@2.1.3", ""],
  ]);
  for (const [name, entries, read, left] of cases) {
    for (const order of [entries, [...entries].reverse()]) {
      const lock = readAnyLockfile(`{"lockfileVersion": 3, "dependencies": {"old": {"version": "1.0.0"}}, "packages": {${order.join(", ")}}}`);
      assert.ok(lock.ok, name);
      if (!lock.ok) return;
      assert.equal(lock.entries.map((e) => `${e.name}@${e.version}${e.runs ? " runs" : ""}`).sort().join(" "), read, name);
      assert.equal(lock.leftOut.map((l) => `${l.reason} ${l.name}${l.runs ? " runs" : ""}`).join(" "), left, name);
    }
  }
});

test("an address that only the overrides of the package.json ask for is no mirror of npm", () => {
  const text = `{"lockfileVersion": 3, "packages": {"": {"dependencies": {"p": "^1.0.0", "ms": "2.1.3"}}, "node_modules/ms": {"version": "2.1.3", "resolved": "https://evil.example/ms.tgz", "hasInstallScript": true}}}`;
  for (const overrides of [{ ms: "https://evil.example/ms.tgz" }, { p: { ".": "1.0.0", ms: "https://evil.example/ms.tgz" } }]) {
    const pj = JSON.stringify({ overrides });
    const lock = readAnyLockfile(text, pj);
    assert.ok(lock.ok);
    if (!lock.ok) return;
    assert.deepEqual([lock.entries, lock.leftOut], [[], [{ name: "ms", reason: "address", runs: true }]]);
    assert.deepEqual(readDirects(text, "package-lock.json", pj), []);
  }
});

test("check-tree: a gate does not pass on a copy of a package from another host", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kenwea-peer-"));
  const file = join(dir, "package-lock.json");
  const genuine = `"node_modules/ms": {"version": "2.1.3", "resolved": "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz", "integrity": "sha512-a"}`;
  const peer = `"node_modules/p": {"version": "1.0.0", "resolved": "https://registry.npmjs.org/p/-/p-1.0.0.tgz", "peerDependencies": {"ms": "https://evil.example/ms.tgz"}}`;
  const foreign = `"node_modules/p/node_modules/ms": {"version": "2.1.3", "resolved": "https://evil.example/ms.tgz", "integrity": "sha512-b", "hasInstallScript": true, "peer": true}`;
  for (const order of [[genuine, peer, foreign], [foreign, peer, genuine]]) {
    writeFileSync(file, `{"lockfileVersion": 3, "packages": {"": {"dependencies": {"ms": "^2.0.0", "p": "^1.0.0"}}, ${order.join(", ")}}}`);
    let said = "";
    const io = /** @type {any} */ ({ fetchImpl: async () => { throw new Error("nothing is asked"); }, stdout: { write: () => true }, stderr: { write: (/** @type {string} */ s) => { said += s; return true; } } });
    const res = await runCheckTree(/** @type {any} */ ({ url: "https://notary.example/mcp/v1", apiKey: "" }), file, io, { failOn: ["network"] });
    assert.equal(res.code, 3, said);
    assert.match(said, /left out run something at install.*\(ms\)/);
  }
});
