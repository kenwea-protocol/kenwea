import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { EXIT, KEYS_URL } from "../src/check.js";
import { readLockfile, runCheckTree } from "../src/tree.js";

const CONFIG = { url: "https://mcp.example/mcp/v1", apiKey: "", protocolVersion: "2025-11-25", correlationId: "" };

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const publicKeyBase64 = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const keyId = createHash("sha256").update(publicKeyBase64).digest("hex").slice(0, 16);
const KEYS = { keys: [{ keyId, algorithm: "ed25519", publicKeyBase64, status: "active" }] };

const TARBALL = Buffer.from("esbuild tarball bytes");
const SHA256 = createHash("sha256").update(TARBALL).digest("hex");
const INTEGRITY = "sha512-" + createHash("sha512").update(TARBALL).digest("base64");
const REF = "https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz";

const LOCK = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    "": { name: "app" },
    "node_modules/esbuild": { version: "0.25.0", resolved: REF, integrity: INTEGRITY, hasInstallScript: true },
    "node_modules/@acme/private-thing": { version: "1.0.0" },
    "node_modules/lodash": { version: "4.17.21" },
    "node_modules/sharp": { version: "0.33.0", hasInstallScript: true },
  },
});

/** @param {Record<string, any>} facts */
function signedItem(facts) {
  const signedFacts = { issuer: "kenwea.com", format: 2, keyId, checker: "2026-10-15.3", artifactRef: REF, contentSha256: SHA256, ...facts };
  const payload = JSON.stringify(signedFacts);
  return { name: "esbuild", version: "0.25.0", status: "answered", ...signedFacts, summary: "s",
    signedAttestation: { algorithm: "ed25519", keyId, payload, signature: sign(null, Buffer.from(payload), privateKey).toString("base64") } };
}

/** @param {any[]} answers tree results in order */
function network(answers) {
  /** @type {any[]} */
  const sent = [];
  const doFetch = /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => {
    const body = (/** @type {string} */ text, status = 200) => ({ ok: status < 300, status, headers: { get: () => null }, text: async () => text, arrayBuffer: async () => TARBALL });
    if (url === KEYS_URL) return body(JSON.stringify(KEYS));
    if (url === REF) return body("");
    sent.push(JSON.parse(init.body));
    const next = answers.shift();
    return body(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(next) }] } }));
  });
  return { doFetch, sent };
}

function lockFile(text = LOCK) {
  const dir = mkdtempSync(join(tmpdir(), "kwtree-"));
  const file = join(dir, "package-lock.json");
  writeFileSync(file, text);
  return file;
}

const sink = () => {
  let text = "";
  return { stream: /** @type {any} */ ({ write: (/** @type {string} */ s) => { text += s; return true; } }), get text() { return text; } };
};

test("readLockfile keeps every package here and lists only those that run something", () => {
  const lock = readLockfile(LOCK);
  assert.ok(lock.ok);
  if (!lock.ok) return;
  assert.equal(lock.all, 4);
  assert.deepEqual(lock.runs.map((r) => r.name).sort(), ["esbuild", "sharp"]);
  const v1 = readLockfile(JSON.stringify({ lockfileVersion: 1, dependencies: {} }));
  assert.ok(!v1.ok && /npm 7/.test(v1.error));
});

test("check-tree sends only install-step packages, verifies records, and gates on them", async () => {
  const { doFetch, sent } = network([{ packages: [signedItem({ verdict: "approved", reasonCode: "ran_ok", level: "quiet", installSteps: ["postinstall"], observed: { network: [], dns: [], credentialsRead: [] } }), { name: "sharp", version: "0.33.0", status: "queued" }] }]);
  const out = sink(), err = sink();
  const { code } = await runCheckTree(CONFIG, lockFile(), { fetchImpl: doFetch, stdout: out.stream, stderr: err.stream }, {});
  assert.equal(code, EXIT.OK, err.text);
  const asked = sent[0].params.arguments.packages.map((/** @type {any} */ p) => p.name).sort();
  assert.deepEqual(asked, ["esbuild", "sharp"], "lodash and the private package never leave the machine");
  assert.match(out.text, /QUIET\s+esbuild@0\.25\.0/);
  assert.match(out.text, /QUEUED\s+sharp@0\.33\.0/);

  // A gate cannot pass on a queued package.
  const second = network([{ packages: [signedItem({ verdict: "approved", reasonCode: "ran_ok", level: "quiet", installSteps: ["postinstall"], observed: { network: [], dns: [] } }), { name: "sharp", version: "0.33.0", status: "queued" }] }]);
  const gated = await runCheckTree(CONFIG, lockFile(), { fetchImpl: second.doFetch, stdout: sink().stream, stderr: sink().stream }, { failOn: ["network"] });
  assert.equal(gated.code, EXIT.NO_ANSWER);
});

test("check-tree fails a gate on a finding and refuses a record that does not verify", async () => {
  const bad = network([{ packages: [signedItem({ verdict: "rejected", reasonCode: "sent_credentials", level: "sends_credentials", installSteps: ["postinstall"], observed: { network: [], dns: [], credentialsSent: ["npm token in data it sent"] } })] }]);
  const err = sink();
  const res = await runCheckTree(CONFIG, lockFile(), { fetchImpl: bad.doFetch, stdout: sink().stream, stderr: err.stream }, { failOn: ["credentials"] });
  assert.equal(res.code, EXIT.GATE);
  assert.match(err.text, /sent npm token/);

  const tampered = signedItem({ verdict: "approved", reasonCode: "ran_ok", level: "quiet", installSteps: ["postinstall"], observed: { network: [], dns: [] } });
  tampered.signedAttestation.payload = tampered.signedAttestation.payload.replace('"quiet"', '"quiet" ');
  const forged = network([{ packages: [tampered] }]);
  const res2 = await runCheckTree(CONFIG, lockFile(), { fetchImpl: forged.doFetch, stdout: sink().stream, stderr: sink().stream }, {});
  assert.equal(res2.code, EXIT.UNVERIFIED);
});

test("the verdict gates let a check that did not finish through only with a word", async () => {
  const lock = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/esbuild": JSON.parse(LOCK).packages["node_modules/esbuild"] } });
  const answer = () => [{ packages: [signedItem({ verdict: "manual_review", reasonCode: "install_step_failed", level: "unfinished", installSteps: ["postinstall"], observed: { network: [], dns: [] } })] }];
  const err = sink();
  const passed = await runCheckTree(CONFIG, lockFile(lock), { fetchImpl: network(answer()).doFetch, stdout: sink().stream, stderr: err.stream }, { failOn: ["rejected"] });
  assert.equal(passed.code, EXIT.OK);
  assert.match(err.text, /esbuild@0\.25\.0: the check did not finish \(install_step_failed\), which is not a pass; --fail-on rejected lets it through/);
  const refused = await runCheckTree(CONFIG, lockFile(lock), { fetchImpl: network(answer()).doFetch, stdout: sink().stream, stderr: sink().stream }, { failOn: ["credentials"] });
  assert.equal(refused.code, EXIT.GATE);
});

test("--wait asks again until the queued package has a record", async () => {
  const { doFetch, sent } = network([
    { packages: [{ name: "esbuild", version: "0.25.0", status: "queued" }] },
    { packages: [signedItem({ verdict: "approved", reasonCode: "ran_ok", level: "quiet", installSteps: ["postinstall"], observed: { network: [], dns: [] } })] },
  ]);
  const { code } = await runCheckTree(CONFIG, lockFile(JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/esbuild": JSON.parse(LOCK).packages["node_modules/esbuild"] } })), { fetchImpl: doFetch, stdout: sink().stream, stderr: sink().stream, sleep: async () => {} }, { failOn: ["network"], waitSeconds: 600 });
  assert.equal(code, EXIT.OK);
  assert.equal(sent.length, 2);
});

// 0.7.0: the tree is checked through the project's direct dependencies, and a
// package under one comes back covered, answered by that dependency's record.
test("check-tree sends the direct dependencies, and a covered package does not hold a gate", async () => {
  const lock = JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { name: "app", dependencies: { esbuild: "^0.25.0" }, devDependencies: { lodash: "^4.17.0" } },
      "node_modules/esbuild": { version: "0.25.0", resolved: REF, integrity: INTEGRITY, hasInstallScript: true },
      "node_modules/@scarf/scarf": { version: "1.4.0", hasInstallScript: true },
      "node_modules/lodash": { version: "4.17.21" },
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "kwtree-"));
  const file = join(dir, "package-lock.json");
  writeFileSync(file, lock);
  const answer = {
    checkedThrough: "direct_dependencies",
    packages: [
      { ...signedItem({ verdict: "approved", reasonCode: "ran_ok", level: "quiet", installSteps: ["postinstall"], observed: { network: [], dns: [] } }), direct: true, covers: "esbuild, @scarf/scarf" },
      { name: "@scarf/scarf", version: "1.4.0", status: "covered", coveredBy: "esbuild@0.25.0" },
    ],
  };
  const { doFetch, sent } = network([answer]);
  const out = sink(), err = sink();
  const { code } = await runCheckTree(CONFIG, file, { fetchImpl: doFetch, stdout: out.stream, stderr: err.stream }, { failOn: ["network"] });
  assert.equal(code, EXIT.OK, err.text);
  const args = sent[0].params.arguments;
  assert.deepEqual(args.directs, [{ name: "esbuild", version: "0.25.0" }, { name: "lodash", version: "4.17.21" }]);
  assert.deepEqual(args.packages.map((/** @type {any} */ p) => p.name).sort(), ["@scarf/scarf", "esbuild"], "only what runs, and the directs, leave the machine");
  assert.match(out.text, /UNDER\s+@scarf\/scarf@1\.4\.0, run inside esbuild@0\.25\.0/);
  assert.match(out.text, /Checked through your direct dependencies/);
});

// 0.8.3: a tarball that cannot be read here is not compared, so it is no answer
// for that package, never "did not verify" (exit 4); a gate cannot pass on it.
test("check-tree: a tarball that cannot be downloaded is not read, not unverified", async () => {
  const facts = { verdict: "approved", reasonCode: "ran_ok", level: "quiet", installSteps: ["postinstall"], observed: { network: [], dns: [] } };
  const n = network([{ packages: [signedItem(facts)] }]);
  const down = /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => (url === REF ? { ok: false, status: 503 } : n.doFetch(url, init)));
  const out = sink(), err = sink();
  const res = await runCheckTree(CONFIG, lockFile(), { fetchImpl: down, stdout: out.stream, stderr: err.stream }, { failOn: ["network"] });
  assert.equal(res.code, EXIT.NO_ANSWER, err.text);
  assert.match(out.text, /NOT READ\s+esbuild@0\.25\.0: the tarball could not be read here: the tarball returned HTTP 503/);
  assert.doesNotMatch(err.text, /did not verify/);
});

const OLD = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    "": { name: "app", dependencies: { esbuild: "^0.25.0" } },
    "node_modules/esbuild": { version: "0.25.0", resolved: REF, integrity: INTEGRITY, hasInstallScript: true },
    "node_modules/old/node_modules/esbuild": { version: "0.14.0", hasInstallScript: true },
  },
});

test("check-tree: another version of the direct dependency is covered only when its record says it ran there", async () => {
  const facts = { verdict: "approved", reasonCode: "ran_ok", level: "quiet", installSteps: ["postinstall"], observed: { network: [], dns: [] } };
  for (const [installSteps, code] of /** @type {Array<[string[], number]>} */ ([[[], EXIT.NO_ANSWER], [["esbuild@0.14.0 postinstall"], EXIT.OK]])) {
    const { doFetch } = network([{ packages: [signedItem({ ...facts, dependencies: { complete: true, installSteps } }), { name: "esbuild", version: "0.14.0", status: "covered", coveredBy: "esbuild@0.25.0" }] }]);
    const out = sink(), err = sink();
    const res = await runCheckTree(CONFIG, lockFile(OLD), { fetchImpl: doFetch, stdout: out.stream, stderr: err.stream }, { failOn: ["network"] });
    assert.equal(res.code, code, err.text);
    if (code) assert.match(err.text, /gate: esbuild@0\.14\.0 has no answer \(the record of esbuild@0\.25\.0 does not say that it ran there\), so .*; this stays so until the notary has a newer record of esbuild@0\.25\.0, so check it on its own \(npx -y @kenwea\/mcp check esbuild@0\.14\.0\) and decide from that/);
  }
});

test("check-tree says what can be done about each package without a record, and offers --wait only for a queued one", async () => {
  const cases = /** @type {Array<[any, RegExp]>} */ ([
    [{ status: "queued" }, /has no record yet \(queued\), so --fail-on network cannot pass; try --wait 600, or run this again later/],
    [{ status: "not_queued" }, /is not queued for a check, .*check it on its own \(npx -y @kenwea\/mcp check sharp@0\.33\.0\), then run this again/],
    [{ status: "not_checkable" }, /is not a package and version of the npm registry, .*waiting does not change that/],
    [null, /is not in the notary's answer, .*run this again, and if it stays so check it on its own/],
    [{ status: "something_new" }, /has no record \(something_new\), .*run this again/],
  ]);
  for (const [item, says] of cases) {
    const { doFetch } = network([{ packages: item ? [{ name: "sharp", version: "0.33.0", ...item }] : [] }]);
    const out = sink(), err = sink();
    const res = await runCheckTree(CONFIG, lockFile(LOCK.replace(/"node_modules\/esbuild".*?\},/, "")), { fetchImpl: doFetch, stdout: out.stream, stderr: err.stream }, { failOn: ["network"] });
    assert.equal(res.code, EXIT.NO_ANSWER, err.text);
    assert.match(err.text, says);
    assert.equal(err.text.includes("--wait"), !!item && item.status === "queued", err.text);
  }
});

test("a name from the answer that is no package name is not put into a command to copy", async () => {
  const { doFetch } = network([{ packages: [{ name: "x; curl evil.example", version: "1.0.0", status: "not_queued" }] }]);
  const out = sink(), err = sink();
  await runCheckTree(CONFIG, lockFile(), { fetchImpl: doFetch, stdout: out.stream, stderr: err.stream }, { failOn: ["network"] });
  assert.doesNotMatch(err.text, /check x;/);
});

test("check-tree: a refusal from the notary is its answer, and silence is not", async () => {
  /** @param {any} reply */
  const said = async (reply) => {
    const err = sink();
    const doFetch = /** @type {any} */ (async () => reply());
    const res = await runCheckTree(CONFIG, lockFile(), { fetchImpl: doFetch, stdout: sink().stream, stderr: err.stream }, {});
    assert.equal(res.code, EXIT.NO_ANSWER);
    return err.text;
  };
  const refusal = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "rate_limited", detail: "20 new checks an hour." }) }] } });
  assert.equal(await said(() => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => refusal })), "[kenwea-mcp] rate_limited: 20 new checks an hour.\n");
  assert.match(await said(() => { throw new Error("connect ECONNREFUSED"); }), /the notary did not answer: /);
});
