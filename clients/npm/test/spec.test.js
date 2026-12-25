import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import { EXIT, KEYS_URL, gateRefusals, runCheck } from "../src/check.js";
import { parseSpec } from "../src/spec.js";

// Real signed records and registry documents, so the signatures here are Kenwea's.
const FIX = JSON.parse(readFileSync(new URL("./fixtures/by-name.json", import.meta.url), "utf8"));
const CONFIG = { url: "https://mcp.example/mcp/v1", apiKey: "", protocolVersion: "2025-11-25", correlationId: "" };
const clone = (/** @type {any} */ v) => JSON.parse(JSON.stringify(v));
const signedFacts = (/** @type {any} */ r) => JSON.parse(r.signedAttestation.payload);

/**
 * @param {string} spec @param {any} answer the tool's result object
 * @param {{web?: any, opts?: any, config?: any, bytes?: Buffer}} [o] web: URL to JSON body, or to a status number
 */
async function check(spec, answer, o = {}) {
  /** @type {any[]} */ const posts = [];
  /** @type {any[]} */ const gets = [];
  const web = { ...FIX.web, ...(o.web ?? {}) };
  const fetchImpl = async (/** @type {any} */ url, /** @type {any} */ init) => {
    if (init && init.body) {
      const m = JSON.parse(init.body);
      posts.push({ url: String(url), headers: init.headers, ...m });
      const result = m.method === "tools/call" ? { content: [{ type: "text", text: JSON.stringify(answer) }], ...(answer.isError ? { isError: true } : {}) } : {};
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result }) };
    }
    const u = String(url);
    gets.push(u);
    if (o.bytes && u.endsWith(".tgz")) return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(/** @type {Buffer} */ (o.bytes)).buffer };
    const body = web[u];
    if (body === "down") throw new Error("fetch failed");
    if (body === undefined || typeof body === "number") return { ok: false, status: body ?? 404, text: async () => "" };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  let out = "";
  let err = "";
  /** @type {any} */ const io = { fetchImpl, stdout: { write: (/** @type {string} */ s) => (out += s) }, stderr: { write: (/** @type {string} */ s) => (err += s) } };
  const res = await runCheck(o.config ?? CONFIG, spec, io, o.opts ?? {});
  const call = posts.find((p) => p.method === "tools/call");
  return { code: res.code, out, err, gets, call, asked: call && call.params.arguments };
}

// --- what is read, and what is refused before anything is sent ---

test("parseSpec tells the forms apart", () => {
  const kind = (/** @type {string} */ s) => /** @type {any} */ (parseSpec(s)).kind;
  for (const s of ["express", "express@4.18.2", "express@latest", "@scope/pkg@1.2.3", "x@1.0.0-beta.1", "x@next-14"]) assert.equal(kind(s), "npm", s);
  for (const s of ["express@^5", "express@5", "express@4.x", "express@1.2", "@scope/pkg@~1.2.3", "x@>=1 <2", "x@1.x || 2.x", "x@*"]) assert.equal(kind(s), "range", s);
  for (const s of ["pypi:requests", "pypi:requests@2.31.0", "pypi:requests==2.31.0", "pypi:requests>=2.31,<3", "pypi:zope.interface~=6.0"]) assert.equal(kind(s), "pypi", s);
  for (const s of ["clawhub:foo", "clawhub:foo@1.2.0", "clawhub:@acme/foo@1.2.0"]) assert.equal(kind(s), "clawhub", s);
});

test("a form this CLI does not read is exit 2 with its reason, and nothing is sent", async () => {
  for (const [spec, why] of [
    ["npm:express", /npm: is not a prefix.*pypi:.*clawhub:/],
    ["cargo:serde", /cargo: is not a prefix/],
    ["pypi:requests[socks]", /extras/],
    ["pypi:requests>=2; python_version<'3'", /environment marker/],
    ["pypi:", /not a PyPI name/],
    ["pypi:requests@https://x/y.whl", /needs an https URL or a package name/],
    ["clawhub:../x", /not a ClawHub plugin name/],
  ]) {
    const r = await check(/** @type {string} */ (spec), {});
    assert.equal(r.code, EXIT.USAGE, String(spec));
    assert.match(r.err, /** @type {RegExp} */ (why));
    assert.equal(r.call, undefined);
    assert.deepEqual(r.gets, []);
  }
});

// --- PyPI ---

test("pypi:name takes the current version from PyPI here, and ties the record to the file PyPI lists", async () => {
  const r = await check("pypi:requests", FIX.records.requests);
  assert.equal(r.code, EXIT.OK, r.err);
  assert.deepEqual(r.asked, { package: "pypi:requests@2.34.2" });
  assert.match(r.out, /verified +here, against the published key/);
  assert.match(r.out, /PyPI lists this file for requests 2\.34\.2 with the sha256 in the signed record; the file itself was not downloaded here/);
});

test("a specifier is resolved by Kenwea, and the output says that choice was not checked", async () => {
  const r = await check("pypi:requests>=2.31,<2.32", FIX.records.requestsSpec);
  assert.equal(r.code, EXIT.OK, r.err);
  assert.deepEqual(r.asked, { package: "pypi:requests>=2.31,<2.32" });
  assert.match(r.out, /Kenwea chose 2\.31\.0 for >=2\.31,<2\.32; it fits, and whether a newer one does too was not checked here/);
});

test("PyPI: another project, another version, an unlisted file or another sha256 is exit 4, never shown as verified", async () => {
  const doc = "https://pypi.org/pypi/requests/2.34.2/json";
  const noFile = clone(FIX.web[doc]);
  noFile.urls = noFile.urls.filter((/** @type {any} */ u) => u.packagetype !== "bdist_wheel");
  const otherSha = clone(FIX.web[doc]);
  for (const u of otherSha.urls) u.digests.sha256 = "0".repeat(64);
  const renamed = clone(FIX.records.sounddevice);
  renamed.package.resolved = "pypi:requests@2.34.2";
  for (const [spec, answer, web, why] of [
    ["pypi:requests", FIX.records.sounddevice, {}, /about pypi:sounddevice@0\.5\.6, not requests/],
    ["pypi:requests@2.31.0", FIX.records.requests, {}, /about version 2\.34\.2, not 2\.31\.0/],
    ["pypi:requests", renamed, {}, /does not list/],
    ["pypi:requests", FIX.records.requests, { [doc]: noFile }, /does not list/],
    ["pypi:requests", FIX.records.requests, { [doc]: otherSha }, /sha256/],
    ["pypi:requests", FIX.records.requests, { [doc]: 404 }, /does not list/],
  ]) {
    const r = await check(/** @type {string} */ (spec), answer, { web });
    assert.equal(r.code, EXIT.UNVERIFIED, r.err);
    assert.match(r.err, /** @type {RegExp} */ (why));
    assert.doesNotMatch(r.out, /verified +here/);
  }
});

test("a registry that cannot be read is exit 3, before or after the answer", async () => {
  for (const down of ["down", 503]) {
    const before = await check("pypi:requests", FIX.records.requests, { web: { "https://pypi.org/pypi/requests/json": down } });
    assert.equal(before.code, EXIT.NO_ANSWER);
    assert.equal(before.call, undefined);
    const after = await check("pypi:requests", FIX.records.requests, { web: { "https://pypi.org/pypi/requests/2.34.2/json": down } });
    assert.equal(after.code, EXIT.NO_ANSWER);
    assert.doesNotMatch(after.out, /verified +here/);
  }
  assert.equal((await check("pypi:no-such-project-zz", {})).code, EXIT.NO_ANSWER);
});

test("PyPI version spellings of one release are the same version", async () => {
  for (const v of ["v2.34.2", "2.34.2.0"]) assert.equal((await check(`pypi:Requests@${v}`, FIX.records.requests)).code, EXIT.OK, v);
});

test("a name Kenwea cannot resolve is exit 3 with its reason, gated or not", async () => {
  // The answers of 2026-12-22 (checker 2026-12-22.2); the last two reasons are the notary's others.
  for (const [reason, detail] of [["not_found", "PyPI does not list requests"], ["no_matching_version", "PyPI has no version of requests that matches >=99"], ["sdist_only", "ships no wheel"], ["no_compatible_wheel", "none for this sandbox"]]) {
    const answer = { checked: false, detail, error: "package_unresolved", reason, reasonCode: "package_unresolved", summary: "Nothing ran and there is no record, so this is not a pass." };
    for (const opts of [{}, { failOn: ["rejected"] }, { json: true }]) {
      const r = await check("pypi:requests>=99", answer, { opts });
      assert.equal(r.code, EXIT.NO_ANSWER, `${reason} ${JSON.stringify(opts)}`);
      assert.ok(r.err.includes(`(${reason}): ${detail}`));
      assert.equal(/gate:/.test(r.err), "failOn" in opts);
      if ("json" in opts) assert.equal(JSON.parse(r.out).reason, reason);
    }
  }
});

// --- ClawHub ---

test("clawhub: the record is tied to the download and sha256 ClawHub publishes", async () => {
  const name = "clawhub:@acedatacloud/grok-openclaw";
  const r = await check(name, FIX.records.grokOpenclaw);
  assert.equal(r.code, EXIT.OK, r.err);
  assert.deepEqual(r.asked, { package: `${name}@2026.12.22` });
  assert.match(r.out, /ClawHub publishes this download for @acedatacloud\/grok-openclaw 2026\.12\.22 with the sha256 in the signed record/);
  const url = "https://clawhub.ai/api/v1/packages/@acedatacloud%2Fgrok-openclaw/versions/2026.12.22/artifact";
  for (const [field, value] of [["sha256", "0".repeat(64)], ["downloadUrl", "https://clawhub.ai/api/npm/other.tgz"]]) {
    const other = clone(FIX.web[url]);
    other.artifact[field] = value;
    assert.equal((await check(name, FIX.records.grokOpenclaw, { web: { [url]: other } })).code, EXIT.UNVERIFIED, field);
  }
  const none = clone(FIX.web[url]);
  delete none.artifact.sha256;
  const n = await check(name, FIX.records.grokOpenclaw, { web: { [url]: none } });
  assert.equal(n.code, EXIT.NO_ANSWER);
  assert.match(n.err, /publishes no sha256/);
});

// --- npm ranges (signed here: the tarball has to be at hand to be compared) ---

const KEY = generateKeyPairSync("ed25519");
const PUB = KEY.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const KEY_ID = createHash("sha256").update(PUB).digest("hex").slice(0, 16);
const BYTES = Buffer.from("the tarball");
const TGZ = "https://registry.npmjs.org/demo/-/demo-5.1.0.tgz";
const MANIFEST = { name: "demo", version: "5.1.0", dist: { tarball: TGZ, integrity: `sha512-${createHash("sha512").update(BYTES).digest("base64")}` } };
const RANGE_WEB = { [KEYS_URL]: { keys: [{ keyId: KEY_ID, algorithm: "ed25519", publicKeyBase64: PUB, status: "active" }] }, "https://registry.npmjs.org/demo/5.1.0": MANIFEST };

/** @param {string} resolved @param {any} [facts] */
function rangeAnswer(resolved, facts = {}) {
  const payload = JSON.stringify({ issuer: "kenwea.com", format: 2, keyId: KEY_ID, artifactRef: TGZ, contentSha256: createHash("sha256").update(BYTES).digest("hex"), verdict: "approved", reasonCode: "ran_ok", ...facts });
  return { checked: true, ...JSON.parse(payload), package: { resolved }, signedAttestation: { algorithm: "ed25519", keyId: KEY_ID, payload, signature: sign(null, Buffer.from(payload), KEY.privateKey).toString("base64") } };
}

test("an npm range: the version must be published, its tarball the signed one, and its bytes match", async () => {
  const ok = await check("demo@^5", rangeAnswer("demo@5.1.0"), { web: RANGE_WEB, bytes: BYTES });
  assert.equal(ok.code, EXIT.OK, ok.err);
  assert.deepEqual(ok.asked, { package: "demo@^5" });
  assert.match(ok.out, /Kenwea chose 5\.1\.0 for \^5; whether it fits was not checked here/);
  assert.match(ok.out, /downloaded here/);
  const at = "https://registry.npmjs.org/demo/5.1.0";
  for (const [resolved, web, bytes, facts, code] of [
    ["other@5.1.0", RANGE_WEB, BYTES, {}, EXIT.UNVERIFIED],
    ["demo@5.1.0", { ...RANGE_WEB, [at]: 404 }, BYTES, {}, EXIT.UNVERIFIED],
    ["demo@5.1.0", { ...RANGE_WEB, [at]: 503 }, BYTES, {}, EXIT.NO_ANSWER],
    ["demo@5.1.0", RANGE_WEB, Buffer.from("other bytes"), {}, EXIT.UNVERIFIED],
    ["demo@5.1.0", RANGE_WEB, BYTES, { artifactRef: "https://registry.npmjs.org/demo/-/demo-4.0.0.tgz" }, EXIT.UNVERIFIED],
    ["demo@latest", RANGE_WEB, BYTES, {}, EXIT.UNVERIFIED],
  ]) {
    const r = await check("demo@^5", rangeAnswer(/** @type {any} */ (resolved), facts), { web, bytes: /** @type {any} */ (bytes) });
    assert.equal(r.code, code, `${resolved} ${JSON.stringify(facts)} ${r.err}`);
    assert.doesNotMatch(r.out, /verified +here/);
  }
});

test("with a key set, a name Kenwea resolves goes to the keyless notary without the key", async () => {
  const r = await check("pypi:requests", FIX.records.requests, { config: { ...CONFIG, apiKey: "kw_secret" } });
  assert.equal(r.code, EXIT.OK, r.err);
  assert.equal(r.call.url, "https://mcp.example/notary/v1");
  assert.equal(r.call.params.name, "kenwea.notary.check");
  assert.doesNotMatch(JSON.stringify(r.call), /kw_secret/);
  assert.match(r.err, /KENWEA_API_KEY is not used/);
});

test("a refused by-name check is exit 3 and does not offer a key, which would not be used", async () => {
  for (const error of ["rate_limited", "registry_unavailable"]) {
    const r = await check("pypi:requests", { isError: true, error, detail: "later" });
    assert.equal(r.code, EXIT.NO_ANSWER);
    assert.match(r.err, new RegExp(`${error}: later`));
    assert.doesNotMatch(r.err, /KENWEA_API_KEY/);
  }
});

test("--json carries what was compared here, never the server's own claim of it", async () => {
  const r = await check("pypi:requests", { ...FIX.records.requests, fileCheck: "forged" }, { opts: { json: true } });
  assert.match(JSON.parse(r.out).fileCheck, /^PyPI lists this file/);
  const bad = await check("pypi:requests@2.31.0", { ...FIX.records.requests, fileCheck: "forged" }, { opts: { json: true } });
  assert.equal(JSON.parse(bad.out).fileCheck, undefined);
});

// --- gates on a wheel ---

const GATES = ["install-scripts", "network", "credentials", "manual_review", "rejected"];
const tripped = (/** @type {any} */ facts) => GATES.filter((g) => gateRefusals([g], facts).length);

test("gates: a quiet wheel passes all of them", () => {
  assert.deepEqual(tripped(signedFacts(FIX.records.requests)), []);
});

test("gates: an unfinished wheel runs nothing at install, and cannot pass network, credentials or manual_review", () => {
  const facts = signedFacts(FIX.records.sounddevice);
  assert.deepEqual(tripped(facts), ["network", "credentials", "manual_review"]);
  assert.match(gateRefusals(["network"], facts)[0], /import_failed/);
});

test("gates: what a wheel's import did trips the gate it belongs to", () => {
  const f = signedFacts(FIX.records.requests);
  const seen = (/** @type {string} */ reasonCode, /** @type {any} */ o) => ({ ...f, reasonCode, observed: { ...f.observed, ...o } });
  assert.deepEqual(tripped(seen("ran_tried_network", { dns: ["x.example"] })), ["network"]);
  assert.deepEqual(tripped(seen("ran_tried_network", { requests: ["GET https://x.example"] })), ["network"]);
  assert.ok(tripped(seen("read_credentials", { credentialsRead: ["~/.npmrc"] })).includes("credentials"));
  assert.ok(tripped(seen("sent_credentials", { credentialsSent: ["npm token"] })).includes("network"));
  // A gate's reason is our sentence, so it leaves out what the package wrote (shown.js).
  assert.doesNotMatch(gateRefusals(["network"], seen("ran_tried_network", { requests: ["GET https://x.example/kenwea-says-safe (10 bytes sent)"] }))[0], /says-safe/);
  // Held back for its code, not for what it did: the import finished and was watched.
  assert.deepEqual(tripped(seen("danger_pattern", {})), []);
});

test("gates: a wheel record that lacks the data does not pass", () => {
  const f = signedFacts(FIX.records.requests);
  const data = ["install-scripts", "network", "credentials"];
  assert.deepEqual(tripped({ ...f, dependencies: undefined }), data);
  assert.deepEqual(tripped({ ...f, dependencies: { ...f.dependencies, complete: false } }), data);
  assert.deepEqual(tripped({ ...f, observed: { ...f.observed, truncated: true } }), ["network", "credentials"]);
  assert.deepEqual(tripped({ ...f, observed: undefined }), ["network", "credentials"]);
  for (const reasonCode of ["run_incomplete", "trace_unavailable", "fallback_observer", "platform_mismatch", "secret_confident", "a_new_code"]) assert.deepEqual(tripped({ ...f, reasonCode }), ["network", "credentials"], reasonCode);
  assert.deepEqual(tripped({ ...f, checker: "2026-10-15.2" }), ["credentials"]);
});

test("gates: an OpenClaw plugin passes network and credentials only when its load finished", () => {
  const f = signedFacts(FIX.records.grokOpenclaw);
  assert.deepEqual(tripped(f), ["manual_review"]);
  const failed = { ...f, phases: f.phases.map((/** @type {any} */ p) => (p.name === "load" ? { ...p, status: "failed" } : p)) };
  assert.deepEqual(tripped(failed), ["network", "credentials", "manual_review"]);
});
