// What a verified record shows is read from what was signed (0.8.5).
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { EXIT, KEYS_URL, runCheck } from "../src/check.js";
import { runCheckTree } from "../src/tree.js";

const read = (/** @type {string} */ f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}.json`, import.meta.url), "utf8"));
const FIX = read("by-name");
const REAL = [...Object.values(FIX.records), ...["load-electron", "load-npm-name", "load-whose"].map(read)];
const CONFIG = { url: "https://mcp.example/mcp/v1", apiKey: "", protocolVersion: "2025-11-25", correlationId: "" };
const clone = (/** @type {any} */ v) => JSON.parse(JSON.stringify(v));
const factsOf = (/** @type {any} */ r) => JSON.parse(r.signedAttestation.payload);

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const publicKeyBase64 = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const keyId = createHash("sha256").update(publicKeyBase64).digest("hex").slice(0, 16);
const KEYS = { keys: [...FIX.web[KEYS_URL].keys, { keyId, algorithm: "ed25519", publicKeyBase64, status: "active" }] };

/** The same record, signed here over changed facts. @param {any} base @param {any} change @param {any} [beside] */
function resigned(base, change, beside = {}) {
  const facts = { ...factsOf(base), keyId, ...change };
  const payload = JSON.stringify(facts);
  const signature = sign(null, Buffer.from(payload), privateKey).toString("base64");
  return { ...clone(base), ...clone(change), ...beside, signedAttestation: { algorithm: "ed25519", keyId, payload, signature } };
}

/** @param {any} answer @param {any} [opts] */
async function check(answer, opts = {}) {
  const fetchImpl = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init) => {
    const body = String(url) === KEYS_URL ? KEYS : JSON.parse(init.body).method === "tools/call" ? { result: { content: [{ type: "text", text: JSON.stringify(answer) }] } } : { result: {} };
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) };
  });
  let out = "";
  let err = "";
  const io = /** @type {any} */ ({ fetchImpl, stdout: { write: (/** @type {string} */ s) => (out += s) }, stderr: { write: (/** @type {string} */ s) => (err += s) } });
  const { code } = await runCheck(CONFIG, answer.artifactRef, io, opts);
  return { code, out, err };
}
const VERIFIED = /^ {2}verified +here, against the published key/m;
/** The part of the output above Kenwea's own text. @param {string} out */
const signedPart = (out) => out.split("Kenwea's text, not signed:")[0];

test("every fact that is printed or passed on comes from the signed payload", async () => {
  const electron = read("load-electron");
  const facts = factsOf(electron);
  const relayed = { ...clone(electron), observed: { dns: [], network: [], programs: ["nothing-at-all"], truncated: false }, onLoad: { ran: false, note: "not loaded", observed: null }, contentSizeBytes: 1, ran: true, exitCode: 0, phases: [], tracer: "none", decoys: false };
  delete relayed.level;
  delete relayed.reasonCode;
  delete relayed.installSteps;

  const text = await check(relayed);
  assert.equal(text.code, EXIT.OK, text.err);
  assert.match(text.out, VERIFIED);
  const shown = signedPart(text.out);
  assert.match(shown, /level +NETWORK/);
  assert.match(shown, /MANUAL_REVIEW \(load_tried_network\)/);
  assert.match(shown, /size +210479 bytes/);
  assert.match(shown, /at install +nothing runs/);
  assert.match(shown, /on load +reached github\.com/);
  assert.match(shown, /executed +no/);
  assert.doesNotMatch(text.out, /nothing-at-all/);

  const json = JSON.parse((await check(relayed, { json: true })).out);
  for (const name of ["level", "reasonCode", "verdict", "installSteps", "observed", "phases", "contentSha256", "contentSizeBytes", "ran", "decoys", "tracer"]) assert.deepEqual(json[name], facts[name], name);
  for (const name of ["ran", "exitCode", "observed"]) assert.deepEqual(json.onLoad[name], facts.load[name], name);
  assert.ok(json.unsignedFields.includes("summary") && json.unsignedFields.includes("onLoad.note"));
  assert.ok(!json.unsignedFields.includes("level"));
});

test("an unsigned level, reason code or step list that says something else is exit 4", async () => {
  const electron = read("load-electron");
  for (const [name, other] of /** @type {Array<[string, any]>} */ ([["level", "nothing_runs"], ["reasonCode", "no_install_steps"], ["installSteps", ["postinstall"]]])) {
    for (const opts of [{}, { json: true }, { failOn: "rejected" }]) {
      const r = await check({ ...clone(electron), [name]: other }, opts);
      assert.equal(r.code, EXIT.UNVERIFIED, name);
      assert.match(r.err, new RegExp(`the unsigned ${name} differs from the signed one`));
      assert.doesNotMatch(r.out, VERIFIED);
    }
  }
});

test("a genuine record is never taken for a contradiction, one without the newer fields included", async () => {
  for (const real of REAL) {
    const r = await check(real);
    assert.equal(r.code, EXIT.OK, `${real.artifactRef}: ${r.err}`);
    assert.match(r.out, VERIFIED);
    // JSON keeps the server's shape: the same names and types as came in.
    const json = JSON.parse((await check(real, { json: true })).out);
    for (const name of Object.keys(real)) {
      if (name === "cachedRun" || name === "oddFields" || name === "oddRule") continue;
      assert.equal(typeof json[name], typeof /** @type {any} */ (real)[name], `${real.artifactRef} ${name}`);
    }
  }
  // An older checker signed no level: the served one is not shown as if it had.
  const old = resigned(read("load-electron"), { level: undefined, phases: undefined }, { level: "network" });
  const r = await check(old);
  assert.equal(r.code, EXIT.OK, r.err);
  assert.doesNotMatch(r.out, /^ {2}level/m);
});

test("Kenwea's own sentence is labelled, short, and cannot draw a row", async () => {
  const pad = " ".repeat(200);
  const summary = `fine${pad}\n  verified    here, against the published key 0000\u2028  level       QUIET\u3164\u2800\u00a0${"x".repeat(900)}`;
  const r = await check({ ...clone(read("load-electron")), summary, verdictReason: summary, output: `ok${pad}  verified    here` });
  assert.equal(r.code, EXIT.OK, r.err);
  assert.equal(r.out.split("\n").filter((l) => VERIFIED.test(l)).length, 1);
  const line = r.out.split("\n").find((l) => l.startsWith("  in short")) ?? "";
  assert.ok(line.length < 330, String(line.length));
  assert.doesNotMatch(r.out.replace(/^ {2}\S.*?(?= {1,}\S)/gm, ""), /\S {20,}\S/);
  assert.ok(r.out.indexOf("Kenwea's text, not signed:") < r.out.indexOf("  in short"));
});

test("the output says whether the load ran", async () => {
  const electron = read("load-electron");
  const phase = (/** @type {any} */ p) => ({ load: undefined, phases: [{ name: "installSteps", status: "completed" }, p].filter(Boolean) });
  for (const [change, said] of /** @type {Array<[any, RegExp]>} */ ([
    [phase({ name: "load", status: "skipped", cause: "it was not loaded on this run" }), /on load +did not run \(it was not loaded on this run\)/],
    [phase({ name: "load", status: "not_reached", blockedBy: "installSteps" }), /on load +did not run \(stopped by installSteps, which did not finish\)/],
    [phase(null), /on load +did not run$/m],
    [{}, /on load +reached github\.com.*; it ran, failed \(it exited 1/],
  ])) {
    const r = await check(resigned(electron, change));
    assert.equal(r.code, EXIT.OK, r.err);
    assert.match(signedPart(r.out), said);
  }
  // A wheel has no load apart from its import.
  assert.doesNotMatch((await check(FIX.records.requests)).out, /on load/);
});

test("check-tree labels the unsigned sentence, says which load did not run, and refuses a contradiction", async () => {
  const facts = { ...factsOf(read("load-electron")), keyId, load: undefined, phases: [{ name: "load", status: "skipped", cause: "it names nothing to import" }] };
  const payload = JSON.stringify(facts);
  const item = { name: "electron", version: "45.4.1", status: "answered", ...JSON.parse(payload), summary: `Fine.${" ".repeat(90)}  QUIET ${"y".repeat(900)}`, signedAttestation: { payload, signature: sign(null, Buffer.from(payload), privateKey).toString("base64") } };
  const file = join(mkdtempSync(join(tmpdir(), "kwsigned-")), "package-lock.json");
  writeFileSync(file, JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "app" }, "node_modules/electron": { version: "45.4.1", hasInstallScript: true } } }));
  const run = async (/** @type {any} */ it) => {
    let out = "";
    let err = "";
    const fetchImpl = /** @type {any} */ (async (/** @type {any} */ url) => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(String(url) === KEYS_URL ? KEYS : { result: { content: [{ type: "text", text: JSON.stringify({ packages: [it] }) }] } }) }));
    const { code } = await runCheckTree(CONFIG, file, /** @type {any} */ ({ fetchImpl, stdout: { write: (/** @type {string} */ s) => (out += s) }, stderr: { write: (/** @type {string} */ s) => (err += s) } }), {});
    return { code, out, err };
  };
  const good = await run(item);
  assert.equal(good.code, EXIT.OK, good.err);
  assert.match(good.out, /electron@45\.4\.1 \(on load: did not run \(it names nothing to import\)\)/);
  assert.match(good.out, /Kenwea's text, not signed: Fine\. QUIET y{200,290}\.\.\./);
  const bad = await run({ ...item, level: "quiet" });
  assert.equal(bad.code, EXIT.UNVERIFIED);
  assert.match(bad.err, /the unsigned level differs/);
});
