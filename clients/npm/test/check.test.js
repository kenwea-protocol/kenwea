import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";

import { parseArgs } from "../src/cli.js";
import { EXIT, KEYS_URL, gateRefusals, runCheck, sanitize } from "../src/check.js";

const CONFIG = {
  url: "https://mcp.example/mcp/v1",
  apiKey: "",
  protocolVersion: "2025-11-25",
  correlationId: "",
};
const KEYED = { ...CONFIG, apiKey: "kw_existing" };
const URL_REF = "https://example.com/tool.js";

// --- a signing harness: real Ed25519 keys, a published list, signed records ---

/** @param {string} status @param {string} [reason] */
function makeKey(status, reason) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyBase64 = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const keyId = createHash("sha256").update(publicKeyBase64).digest("hex").slice(0, 16);
  return { privateKey, entry: { keyId, algorithm: "ed25519", publicKeyBase64, status, ...(reason ? { reason } : {}) } };
}
const ACTIVE = makeKey("active");
const REVOKED = makeKey("revoked", "the seed was kept where it could have been copied");
const KEY_LIST = { keys: [ACTIVE.entry, REVOKED.entry] };

/**
 * A result the way the notary returns it: unsigned fields beside a signed payload.
 * @param {Record<string, any>} facts the signed facts (artifactRef defaults to URL_REF)
 * @param {{key?: any, format1?: boolean, unsigned?: Record<string, any>}} [o]
 */
function record(facts, o = {}) {
  const key = o.key ?? ACTIVE;
  const signedFacts = {
    issuer: "kenwea.com",
    ...(o.format1 ? {} : { format: 2, keyId: key.entry.keyId }),
    artifactRef: URL_REF,
    contentSha256: "ab".repeat(32),
    verdict: "approved",
    reasonCode: "ran_ok",
    ...facts,
  };
  const payload = JSON.stringify(signedFacts);
  return {
    checked: true,
    ran: true,
    exitCode: 0,
    ...signedFacts,
    ...(o.unsigned ?? {}),
    signedAttestation: {
      algorithm: "ed25519",
      keyId: key.entry.keyId,
      payload,
      signature: sign(null, Buffer.from(payload), key.privateKey).toString("base64"),
    },
  };
}

const toolResult = (/** @type {any} */ payload) => ({
  jsonrpc: "2.0",
  id: 1,
  result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
});
const INIT = { jsonrpc: "2.0", id: 1, result: {} };

/**
 * One fetch double for everything the command reaches: MCP POSTs answered from a
 * queue, the key list, the registry manifest and the tarball by URL.
 * @param {any[]} mcp ordered MCP responses
 * @param {{keys?: any, manifest?: any, tarball?: Buffer}} [web]
 */
function network(mcp, web = {}) {
  /** @type {any[]} */
  const posts = [];
  /** @type {string[]} */
  const postUrls = [];
  /** @type {string[]} */
  const gets = [];
  const queue = [...mcp];
  const impl = async (/** @type {any} */ url, /** @type {any} */ init) => {
    const u = String(url);
    if (init && init.body) {
      posts.push(JSON.parse(init.body));
      postUrls.push(u);
      const body = queue.shift() ?? INIT;
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) };
    }
    gets.push(u);
    if (u === KEYS_URL) return { ok: true, status: 200, text: async () => JSON.stringify(web.keys ?? KEY_LIST) };
    if (u.startsWith("https://registry.npmjs.org/") && !u.endsWith(".tgz")) {
      return { ok: !!web.manifest, status: web.manifest ? 200 : 404, text: async () => JSON.stringify(web.manifest ?? {}) };
    }
    if (web.tarball && u.endsWith(".tgz")) {
      const bytes = web.tarball;
      return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
    }
    return { ok: false, status: 404, text: async () => "" };
  };
  return { posts, postUrls, gets, impl };
}

function sink() {
  /** @type {string[]} */
  const chunks = [];
  return { write: (/** @type {string} */ s) => chunks.push(s), text: () => chunks.join("") };
}

/**
 * The doubles are deliberately partial; casting here rather than loosening
 * runCheck's own JSDoc keeps the production signature honest.
 * @param {any} fetchImpl @param {any} stdout @param {any} stderr
 * @returns {any}
 */
function io(fetchImpl, stdout = sink(), stderr = sink()) {
  return { fetchImpl, stdout, stderr };
}

/** @param {any} result @param {any} [opts] @param {any} [config] */
async function check(result, opts = {}, config = KEYED) {
  const n = network([INIT, toolResult(result)]);
  const out = sink();
  const err = sink();
  const res = await runCheck(config, URL_REF, io(n.impl, out, err), opts);
  return { res, out: out.text(), err: err.text(), n };
}

// --- the command line ---

// The bug this catches was live for one edit: `check` and the URL are both bare
// words, and the original parser let the LAST bare word win, so
// `check https://x/y.js` parsed the URL as the command and ran the proxy instead.
test("parseArgs keeps the command and the artifact separate", () => {
  const parsed = parseArgs(["check", URL_REF]);
  assert.equal(parsed.command, "check");
  assert.equal(parsed.artifactRef, URL_REF);
  assert.deepEqual(parsed.errors, []);
});

test("parseArgs still honours flags around the artifact", () => {
  const parsed = parseArgs(["check", URL_REF, "--key", "kw_x", "--fail-on", "install-scripts,network", "--json"]);
  assert.equal(parsed.artifactRef, URL_REF);
  assert.equal(parsed.overrides.apiKey, "kw_x");
  assert.equal(parsed.failOn, "install-scripts,network");
  assert.equal(parsed.json, true);
  assert.deepEqual(parsed.errors, []);
});

// Until 0.3.0 an unknown option was ignored and a trailing --fail-on read
// undefined: a misspelt gate passed the build.
test("parseArgs refuses what it does not understand", () => {
  assert.match(parseArgs(["check", URL_REF, "--fail-onn", "rejected"]).errors.join(), /unknown option "--fail-onn"/);
  assert.match(parseArgs(["check", URL_REF, "--fail-on"]).errors.join(), /--fail-on needs a value/);
  assert.match(parseArgs(["check", URL_REF, "--fail-on", "--json"]).errors.join(), /--fail-on needs a value/);
  assert.match(parseArgs(["check", URL_REF, "extra"]).errors.join(), /unexpected argument "extra"/);
  assert.match(parseArgs(["chekc", URL_REF]).errors.join(), /unknown command "chekc"/);
  assert.match(parseArgs(["doctor", "x"]).errors.join(), /unexpected argument "x"/);
  assert.equal(parseArgs(["check", URL_REF, "--no-verify"]).verify, false);
});

test("a non-https artifact is refused locally, before any request is made", async () => {
  const n = network([]);
  const err = sink();
  const res = await runCheck(CONFIG, "ftp://example.com/x.js", io(n.impl, sink(), err));
  assert.equal(res.code, EXIT.USAGE);
  assert.equal(n.posts.length + n.gets.length, 0, "must not spend a round trip on an input we can already reject");
  assert.match(err.text(), /https URL/);
});

// --- routes ---

// Someone who has never heard of Kenwea types one line and gets a verdict. With
// no key it asks the keyless notary and creates nothing on their behalf.
test("with no key it asks the keyless notary and creates nothing", async () => {
  const { res, n, out } = await check(record({}), {}, CONFIG);
  assert.equal(res.code, EXIT.OK);
  assert.equal(res.verdict, "approved");
  assert.equal(n.posts.length, 2, "initialize and the check, nothing else");
  assert.equal(n.posts[1].params.name, "kenwea.notary.check");
  assert.ok(n.postUrls.every((u) => u === "https://mcp.example/notary/v1"), `went to ${n.postUrls.join(", ")}`);
  assert.ok(!n.posts.some((c) => c.params && c.params.name === "kenwea.onboarding.registerSelf"));
  assert.doesNotMatch(out, /kw_/);
});

test("an existing key keeps the keyed route and its own quota", async () => {
  const { n } = await check(record({}));
  assert.equal(n.posts[1].params.name, "kenwea.sandbox.check");
  assert.ok(n.postUrls.every((u) => u === CONFIG.url));
});

test("a notary refusal is no answer, with the way around a rate limit", async () => {
  const n = network([
    INIT,
    { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "rate_limited", detail: "resets in 60 seconds" }) }] } },
  ]);
  const err = sink();
  const res = await runCheck(CONFIG, URL_REF, io(n.impl, sink(), err));
  assert.equal(res.code, EXIT.NO_ANSWER);
  assert.match(err.text(), /rate_limited: resets in 60 seconds/);
  assert.match(err.text(), /KENWEA_API_KEY/);
});

// Since 2026-12-26 the server says what went wrong on its side instead of "the
// platform did not answer". It is still no answer: exit 3, asked once.
test("a failure of the platform is no answer, and its sentence is printed", async () => {
  for (const detail of [
    "8 checks are already waiting; nothing was started, try again in a few minutes",
    "the platform had an internal error, so there is no result; correlation id corr_AbC-12_x",
    "the notary could not connect to the platform, so nothing was started; try again in a minute",
  ]) {
    for (const opts of [{}, { failOn: "network" }]) {
      const refusal = { error: "platform_api_unavailable", detail };
      const n = network([INIT, { jsonrpc: "2.0", id: 1, result: { isError: true, structuredContent: refusal, content: [{ type: "text", text: JSON.stringify(refusal) }] } }]);
      const err = sink();
      const res = await runCheck(CONFIG, URL_REF, io(n.impl, sink(), err), opts);
      assert.equal(res.code, EXIT.NO_ANSWER);
      assert.equal(n.posts.length, 2);
      assert.ok(err.text().includes(`platform_api_unavailable: ${detail}`));
    }
  }
});

// --- an honest non-answer ---

test("an unfetchable artifact reports why, claims no verdict, and is not a failure without a gate", async () => {
  const { res, out } = await check({ checked: false, reason: "scheme_not_fetchable", note: "nothing was executed" });
  assert.equal(res.code, EXIT.OK);
  assert.equal(res.verdict, null);
  assert.match(out, /NOT CHECKED/);
  assert.doesNotMatch(out, /APPROVED/);
});

// A gate that asked a question and got no answer must not pass the build.
test("with a gate, an honest non-answer fails closed", async () => {
  const { res, err } = await check({ checked: false, reason: "http_404" }, { failOn: "rejected" });
  assert.equal(res.code, EXIT.NO_ANSWER);
  assert.match(err, /nothing was checked/);
});

// --- verification, here and not by asking the server ---

test("a signed record is verified here against the key it names", async () => {
  const { res, out } = await check(record({ verdict: "rejected", reasonCode: "exited_nonzero", verdictReason: "the artifact ran and exited non-zero" }, { unsigned: { output: "Error: Cannot find module './src/common'", executable: "node", exitCode: 1 } }));
  assert.equal(res.code, EXIT.OK, "reporting a verdict is success when nothing is gated");
  assert.equal(res.verdict, "rejected");
  assert.match(out, /REJECTED \(exited_nonzero\)/);
  assert.match(out, /Cannot find module/, "a verdict without the reason behind it is not actionable");
  assert.match(out, new RegExp(`verified    here, against the published key ${ACTIVE.entry.keyId} \\(active\\)`));
});

test("records that must not be believed exit 4, each with its reason", async () => {
  const good = record({});
  const tampered = structuredClone(good);
  tampered.signedAttestation.payload = tampered.signedAttestation.payload.replace('"approved"', '"rejected"');
  tampered.verdict = "rejected";
  const unsigned = { ...good, signedAttestation: undefined };
  /** @type {Record<string, [any, RegExp]>} */
  const cases = {
    "altered after signing": [tampered, /does not match the payload/],
    "signed with a revoked key": [record({}, { key: REVOKED }), /revoked \(the seed was kept/],
    "an unpublished key": [record({}, { key: makeKey("active") }), /not in the published key list/],
    "no signature": [unsigned, /no signature/],
    "about another address": [record({ artifactRef: "https://example.com/other.js" }), /is about https:\/\/example.com\/other.js/],
    "unsigned verdict disagrees": [record({ verdict: "rejected" }, { unsigned: { verdict: "approved" } }), /unsigned verdict differs/],
    "another issuer": [record({ issuer: "example.org" }), /issuer/],
  };
  for (const [name, [result, why]] of Object.entries(cases)) {
    const { res, err } = await check(result, { failOn: "rejected" });
    assert.equal(res.code, EXIT.UNVERIFIED, name);
    assert.match(err, why, name);
  }
});

// The published keys come from another host than the notary. When they cannot be
// read, nothing was found wrong with the record: it could not be checked. A hook
// asks the person about exit 4 ("did not verify") and only notes exit 3, so this
// must not look like an altered record (2026-10-31).
test("published keys that cannot be read are no answer (exit 3), not an unverified record (exit 4)", async () => {
  /** @type {Record<string, (url: any, init: any, base: any) => Promise<any>>} */
  const ways = {
    "the connection fails": async () => {
      throw new TypeError("fetch failed");
    },
    "the web host answers 503": async () => ({ ok: false, status: 503, text: async () => "" }),
    "the list holds no usable key": async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ keys: [] }) }),
  };
  for (const [name, fail] of Object.entries(ways)) {
    for (const opts of [{}, { failOn: "rejected" }]) {
      const n = network([INIT, toolResult(record({}))]);
      const impl = async (/** @type {any} */ url, /** @type {any} */ init) => (String(url) === KEYS_URL && !(init && init.body) ? fail(url, init, n.impl) : n.impl(url, init));
      const err = sink();
      const res = await runCheck(KEYED, URL_REF, io(impl, sink(), err), opts);
      assert.equal(res.code, EXIT.NO_ANSWER, `${name} ${JSON.stringify(opts)}`);
      assert.match(err.text(), /could not be verified, so nothing is claimed about it: could not read the published keys/, name);
      assert.doesNotMatch(err.text(), /did not verify/, name);
    }
  }
  // The same record with the keys reachable and a signature that is wrong stays exit 4.
  const tampered = record({});
  tampered.signedAttestation.payload = tampered.signedAttestation.payload.replace('"approved"', '"rejected"');
  const { res } = await check(tampered);
  assert.equal(res.code, EXIT.UNVERIFIED);
});

// The answer to initialize is unused, so a server that gives no HTTP answer at all
// ends the check there instead of costing the check's own two-minute wait on top.
test("a server that does not answer the initialize probe ends the check at once", async () => {
  let calls = 0;
  const impl = async () => {
    calls += 1;
    throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  };
  const err = sink();
  const res = await runCheck(KEYED, URL_REF, io(impl, sink(), err));
  assert.equal(res.code, EXIT.NO_ANSWER);
  assert.equal(calls, 1, "the check proper is never sent");
  assert.match(err.text(), /check failed: .*timeout/);
});

test("an HTTP error answer to initialize does not stop the check", async () => {
  const n = network([toolResult(record({}))]); // the initialize POST is answered below, not from this queue
  let first = true;
  const impl = async (/** @type {any} */ url, /** @type {any} */ init) => {
    if (init && init.body && first) {
      first = false;
      return { ok: false, status: 500, headers: { get: () => null }, text: async () => "" };
    }
    return n.impl(url, init);
  };
  const res = await runCheck(KEYED, URL_REF, io(impl, sink(), sink()));
  assert.equal(res.code, EXIT.OK);
  assert.equal(res.verdict, "approved");
});

test("a record from before keys were named is tried against every published key", async () => {
  const { res } = await check(record({}, { format1: true }));
  assert.equal(res.code, EXIT.OK);
  const { res: old, err } = await check(record({}, { format1: true, key: REVOKED }));
  assert.equal(old.code, EXIT.UNVERIFIED);
  assert.match(err, /revoked/);
});

test("--no-verify is for a server without Kenwea's key, and gates still read the record", async () => {
  const { res } = await check({ checked: true, verdict: "approved", ran: true, exitCode: 0 }, { verify: false });
  assert.equal(res.code, EXIT.OK);
  const { res: gated } = await check({ checked: true, verdict: "rejected" }, { verify: false, failOn: "rejected" });
  assert.equal(gated.code, EXIT.GATE);
});

// --- gates read the signed facts ---

test("verdict gates: rejected fails on rejected; manual_review also on manual_review", async () => {
  for (const [verdict, gate, code] of [
    ["rejected", "rejected", EXIT.GATE],
    ["manual_review", "rejected", EXIT.OK],
    ["approved", "rejected", EXIT.OK],
    ["manual_review", "manual_review", EXIT.GATE],
    ["rejected", "manual_review", EXIT.GATE],
    ["notarized", "manual_review", EXIT.OK],
    ["approved", undefined, EXIT.OK],
    ["rejected", undefined, EXIT.OK],
  ]) {
    const { res } = await check(record({ verdict }), { failOn: gate });
    assert.equal(res.code, code, `${verdict} under --fail-on ${gate}`);
  }
});

test("a verdict this client does not know fails a verdict gate closed", () => {
  assert.match(gateRefusals(["rejected"], { verdict: "approved_with_caveats" }).join(), /not one this client knows/);
});

test("install-scripts fails when anything runs at install, and when the record does not say", () => {
  assert.deepEqual(gateRefusals(["install-scripts"], { verdict: "manual_review", reasonCode: "no_install_steps", installSteps: [] }), []);
  // No steps without no_install_steps is a check that did not find out (2026-10-15).
  for (const code of ["extract_failed", "no_manifest", "report_unreliable", "runner_busy", undefined]) {
    assert.match(gateRefusals(["install-scripts"], { verdict: "manual_review", reasonCode: code, installSteps: [] }).join(), /did not find out/, String(code));
  }
  assert.match(gateRefusals(["install-scripts"], { verdict: "approved", installSteps: ["postinstall"] }).join(), /runs 1 install step \(postinstall\)/);
  assert.match(gateRefusals(["install-scripts"], { verdict: "approved" }).join(), /does not say what runs at install/);
});

test("network fails on any attempt, passes when nothing ran, and cannot pass on a cut trace", () => {
  const quiet = { network: [], dns: [], programs: ["node"], missing: [], truncated: false };
  assert.deepEqual(gateRefusals(["network"], { installSteps: ["postinstall"], observed: quiet }), []);
  assert.deepEqual(gateRefusals(["network"], { reasonCode: "no_install_steps", installSteps: [] }), [], "nothing runs, so nothing reached");
  assert.match(gateRefusals(["network"], { reasonCode: "extract_failed", installSteps: [] }).join(), /did not find out/, "a forged extract_failed must not pass");
  assert.match(gateRefusals(["network"], { installSteps: ["postinstall"], observed: { ...quiet, dns: ["scarf.sh"] } }).join(), /scarf\.sh/);
  assert.match(gateRefusals(["network"], { installSteps: ["postinstall"], observed: { ...quiet, network: ["93.184.215.14:443"] } }).join(), /93\.184/);
  assert.match(gateRefusals(["network"], { installSteps: ["postinstall"], observed: { ...quiet, truncated: true } }).join(), /cannot say/);
  assert.match(gateRefusals(["network"], { installSteps: ["postinstall"] }).join(), /cannot say/);
  // esbuild on 2026-10-08: stopped at our step limit having reached nothing yet.
  // Checker 2026-12-22.3: this run was quiet, an earlier run of the same bytes was not. observed is this run's, so
  // the code is what every released gate refuses on, with install steps, without any, and for a wheel.
  const held = { checker: "2026-12-22.3", level: "network", reasonCode: "run_incomplete", observed: quiet, earlier: { level: "network", observed: { ...quiet, dns: ["scarf.sh"] } } };
  assert.equal(gateRefusals(["network"], { ...held, installSteps: ["postinstall"] }).length, 1);
  assert.equal(gateRefusals(["network"], { ...held, installSteps: [], dependencies: { installSteps: ["@scarf/scarf@1.4.0 postinstall"] } }).length, 1);
  assert.equal(gateRefusals(["network"], { ...held, installSteps: [] }).length, 1);
  assert.equal(gateRefusals(["network"], { ...held, artifactRef: "https://files.pythonhosted.org/packages/x/x-1.0.0-py3-none-any.whl", dependencies: { complete: true } }).length, 1);
  assert.match(gateRefusals(["network"], { reasonCode: "step_timed_out", installSteps: ["postinstall"], observed: { ...quiet, programs: ["node", "npm"] } }).join(), /did not finish/);
});

test("several gates are all applied, from the signed facts", async () => {
  const { res, err } = await check(
    record({ verdict: "manual_review", reasonCode: "ran_tried_network", installSteps: ["postinstall"], observed: { network: [], dns: ["scarf.sh"], programs: ["node"], missing: [], truncated: false } }),
    { failOn: "install-scripts,network" },
  );
  assert.equal(res.code, EXIT.GATE);
  assert.match(err, /install step/);
  assert.match(err, /scarf\.sh/);
});

// --- an npm package: resolved, checked, and tied to the bytes npm installs ---

const TARBALL_URL = "https://registry.npmjs.org/express/-/express-4.18.2.tgz";
const BYTES = Buffer.from("the tarball npm would install");
const SHA256 = createHash("sha256").update(BYTES).digest("hex");
const MANIFEST = {
  name: "express",
  version: "4.18.2",
  dist: { tarball: TARBALL_URL, integrity: "sha512-" + createHash("sha512").update(BYTES).digest("base64") },
};

/** @param {any} result @param {any} [web] @param {any} [opts] */
async function checkPackage(result, web = {}, opts = {}) {
  const n = network([INIT, toolResult(result)], { manifest: MANIFEST, tarball: BYTES, ...web });
  const out = sink();
  const err = sink();
  const res = await runCheck(KEYED, "express@4.18.2", io(n.impl, out, err), opts);
  return { res, n, out: out.text(), err: err.text() };
}

test("a package name is resolved, checked, and the record tied to the tarball npm installs", async () => {
  const { res, n, out } = await checkPackage(record({ artifactRef: TARBALL_URL, contentSha256: SHA256, installSteps: [] }));
  assert.equal(res.code, EXIT.OK);
  assert.ok(n.gets.some((u) => /registry\.npmjs\.org\/express\/4\.18\.2$/.test(u)), "asks the registry");
  assert.equal(n.posts[1].params.arguments.artifactRef, TARBALL_URL, "checks the resolved tarball, not the spec");
  assert.ok(n.gets.includes(TARBALL_URL), "downloads the tarball to compare");
  assert.match(out, /Resolved express@4\.18\.2/);
  assert.match(out, /at install  nothing runs/);
});

test("a record about other bytes than npm's is refused", async () => {
  const other = await checkPackage(record({ artifactRef: TARBALL_URL, contentSha256: "cd".repeat(32) }));
  assert.equal(other.res.code, EXIT.UNVERIFIED);
  assert.match(other.err, /not about the bytes npm installs/);
  const badIntegrity = await checkPackage(record({ artifactRef: TARBALL_URL, contentSha256: SHA256 }), { manifest: { ...MANIFEST, dist: { ...MANIFEST.dist, integrity: "sha512-AAAA" } } });
  assert.equal(badIntegrity.res.code, EXIT.UNVERIFIED);
  assert.match(badIntegrity.err, /integrity/);
});

test("a package the registry does not know is no answer", async () => {
  const { res, err } = await checkPackage(record({}), { manifest: null });
  assert.equal(res.code, EXIT.NO_ANSWER);
  assert.match(err, /could not resolve/);
});

// --- output ---

test("--json prints only the result object on stdout, notices on stderr", async () => {
  const { res, out, err } = await checkPackage(record({ artifactRef: TARBALL_URL, contentSha256: SHA256 }), {}, { json: true });
  assert.equal(res.code, EXIT.OK);
  assert.equal(JSON.parse(out).contentSha256, SHA256);
  assert.match(err, /Resolved express/);
  assert.doesNotMatch(out, /Resolved/);
});

test("--json still honours --fail-on for the exit code", async () => {
  const { res, out } = await check(record({ verdict: "rejected" }), { json: true, failOn: "rejected" });
  assert.equal(res.code, EXIT.GATE);
  assert.equal(JSON.parse(out).verdict, "rejected", "and the JSON is still emitted");
});

// A package's own install output reaches a CI log through this command. It must
// not be able to speak to the runner or the terminal.
test("output from the package cannot issue workflow commands or escape sequences", async () => {
  const hostile = "fine\n::set-output name=verdict::approved\n  ::add-mask::x\n##[error]fake\n\u001b[2Jcleared\u0007";
  const { out } = await check(record({}, { unsigned: { output: hostile } }));
  assert.doesNotMatch(out, /^\s*::/m);
  assert.doesNotMatch(out, /##\[/);
  assert.doesNotMatch(out, /\u001b|\u0007/);
  assert.match(out, /: :set-output/);
  assert.equal(sanitize("a\u001b]0;title\u0007b"), "ab");
});

test("credentials: fails on a decoy read or sent, passes a quiet run, refuses an older checker", () => {
  const quiet = { network: [], dns: [], programs: ["node"], missing: [], truncated: false };
  const base = { checker: "2026-10-15.2", reasonCode: "ran_ok", installSteps: ["postinstall"] };
  assert.deepEqual(gateRefusals(["credentials"], { ...base, observed: quiet }), []);
  assert.match(gateRefusals(["credentials"], { ...base, observed: { ...quiet, credentialsRead: ["~/.npmrc (npm token)"] } }).join(), /read ~\/\.npmrc/);
  assert.match(gateRefusals(["credentials"], { ...base, observed: { ...quiet, credentialsSent: ["npm token in data it sent"] } }).join(), /sent npm token/);
  assert.match(gateRefusals(["credentials"], { ...base, checker: "2026-10-15.1", observed: quiet }).join(), /did not plant decoy/);
  assert.deepEqual(gateRefusals(["credentials"], { checker: "2026-10-08.3", reasonCode: "no_install_steps", installSteps: [] }), [], "nothing runs, so nothing touched");
  assert.match(gateRefusals(["network"], { ...base, observed: { ...quiet, credentialsSent: ["GitHub token in the arguments of wget"] } }).join(), /send a credential/);
});

// 0.7.0: a package with no install step of its own whose dependency runs one
// (swagger-ui-express through @scarf/scarf) is gated on what that step did.
test("a gate reads the dependency tree's install steps", async () => {
  const { gateRefusals } = await import("../src/check.js");
  const facts = {
    verdict: "manual_review", reasonCode: "ran_tried_network", level: "network", installSteps: [],
    dependencies: { installSteps: ["@scarf/scarf@1.4.0 postinstall"] },
    observed: { network: [], dns: ["scarf.sh"], truncated: false },
  };
  assert.deepEqual(gateRefusals(["network"], facts), ["it tried to reach the network (scarf.sh) and --fail-on network is set"]);
  assert.match(gateRefusals(["install-scripts"], facts)[0], /its dependencies run 1 install step/);
  const quiet = { ...facts, reasonCode: "ran_ok", level: "quiet", observed: { network: [], dns: [], truncated: false } };
  assert.deepEqual(gateRefusals(["network"], quiet), [], "a quiet tree passes the network gate");
});

// When both the registry integrity and the record's sha256 fail, both are named
// (2026-11-12, lilt on Moltbook).
test("matchTarball reports both hash failures, not only the first", async () => {
  const { matchTarball } = await import("../src/check.js");
  const bytes = Buffer.from("tarball bytes");
  const doFetch = async () => new Response(bytes);
  const r = await matchTarball(doFetch, { tarball: "https://example.org/x.tgz", integrity: "sha512-" + Buffer.alloc(64).toString("base64"), shasum: "" }, "0".repeat(64));
  assert.equal(r.ok, false);
  assert.match(r.error, /integrity hash/);
  assert.match(r.error, /has sha256 [0-9a-f]{64}, the record 0{64}/);
  const { createHash } = await import("node:crypto");
  const good = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const one = await matchTarball(doFetch, { tarball: "https://example.org/x.tgz", integrity: good, shasum: "" }, "0".repeat(64));
  assert.equal(one.ok, false);
  assert.doesNotMatch(one.error, /integrity hash/);
  const sha = createHash("sha256").update(bytes).digest("hex");
  assert.deepEqual(await matchTarball(doFetch, { tarball: "https://example.org/x.tgz", integrity: good, shasum: "" }, sha), { ok: true });
});

test("a record page is printed only when it is a kenwea.com record", async () => {
  const { recordPage } = await import("../src/check.js");
  const good = "https://www.kenwea.com/notary/r/" + "ab".repeat(16);
  assert.equal(recordPage({ record: { recordUrl: good } }), good);
  for (const bad of ["https://evil.example/notary/r/" + "ab".repeat(16), good + "?x", "", null]) {
    assert.equal(recordPage({ record: { recordUrl: bad } }), "");
  }
  assert.equal(recordPage({}), "");
});

// --- the look at rule (0.8.2) and which run a cached answer is ---

const ODD_FACTS = {
  phases: [{ name: "installSteps", status: "completed" }, { name: "load", status: "failed", cause: "it exited 1; many libraries need configuration" }],
  observed: { dns: [], network: [], programs: ["node"], missing: ["git"], truncated: false },
};

test("the look at line and the JSON name the rule that counted", async () => {
  const { out } = await check(record(ODD_FACTS));
  assert.match(out, /look at {5}2 \(rule odd-1\): load failed \(it exited 1\); a step looked for git and did not find it/);
  const { out: clean } = await check(record({ phases: [{ name: "load", status: "completed" }] }));
  assert.match(clean, /look at {5}nothing else in the record \(rule odd-1\)/);
  const { out: json } = await check(record(ODD_FACTS), { json: true });
  const parsed = JSON.parse(json);
  assert.equal(parsed.oddRule, "odd-1");
  assert.equal(parsed.oddFields.length, 2);
});

test("a cached answer says when its verified run was signed and which sha256 it covers", async () => {
  const sha = "cd".repeat(32);
  // The unsigned issuedAt and cachedRun disagree on purpose: only the verified
  // facts are printed. (An unsigned contentSha256 that disagrees fails
  // verification outright, which an earlier test covers.)
  const r = record({ issuedAt: "2026-11-14T10:00:00Z", contentSha256: sha },
    { unsigned: { cached: true, issuedAt: "1999-01-01T00:00:00Z", cachedRun: { issuedAt: "1999-01-01T00:00:00Z", contentSha256: "ee".repeat(32) } } });
  const { out } = await check(r);
  assert.match(out, new RegExp(`cached {6}the run signed at 2026-11-14T10:00:00Z over sha256 ${sha}; nothing was run again`));
  // Not verified (--no-verify): no time or hash is claimed for the run.
  const { out: unverified } = await check(r, { verify: false });
  assert.match(unverified, /cached {6}the record issued for these bytes earlier; nothing was run again/);
  assert.doesNotMatch(unverified, /run signed at/);
  // --json: the server's cachedRun is replaced by the verified one, and with
  // --no-verify none is passed on and no rule is named.
  const { out: json } = await check(r, { json: true });
  assert.deepEqual(JSON.parse(json).cachedRun, { issuedAt: "2026-11-14T10:00:00Z", contentSha256: sha });
  const { out: rawJson } = await check(r, { json: true, verify: false });
  const raw = JSON.parse(rawJson);
  assert.equal(raw.cachedRun, undefined, "an unverified cachedRun must not reach --json");
  assert.equal(raw.oddRule, undefined, "odd-1 reads the signed payload; an unverified count names no rule");
  assert.match(raw.oddNote, /not verified/);
  // A record that does not verify passes no cachedRun on either.
  const tampered = structuredClone(r);
  tampered.signedAttestation.payload = tampered.signedAttestation.payload.replace('"approved"', '"rejected"');
  const { out: badJson } = await check(tampered, { json: true });
  assert.equal(JSON.parse(badJson).cachedRun, undefined);
  // Not cached: no cached line at all.
  const { out: fresh } = await check(record({ issuedAt: "2026-11-14T10:00:00Z" }));
  assert.doesNotMatch(fresh, /cached {6}/);
});

// --- the load (0.8.3) ---
// Since checker 2026-10-15 the package is imported once after its install, and
// what that import reached or opened is signed in load.observed and can set the
// verdict. The fixtures are real @kenwea/mcp 0.8.2 --json results from
// 2026-11-23: whose@0.0.1 (load_sent_credentials, rejected), npm-name@8.1.1
// (load_read_credentials) and electron@45.4.1 (load_tried_network).
const { readFileSync } = await import("node:fs");
const realFacts = (/** @type {string} */ name) =>
  JSON.parse(JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")).signedAttestation.payload);
const WHOSE = realFacts("load-whose.json");
const NPM_NAME = realFacts("load-npm-name.json");
const ELECTRON = realFacts("load-electron.json");
// The real facts, to be signed again with the test key (record() adds its own keyId).
const resign = (/** @type {any} */ { keyId, ...rest }) => rest;
const QUIET_STEP = { network: [], dns: [], programs: ["node"], missing: [], truncated: false };

test("real load records: the network and credentials gates read what the load did", () => {
  assert.equal(WHOSE.reasonCode, "load_sent_credentials");
  assert.match(gateRefusals(["network"], WHOSE).join(), /loading it once after install tried to send a credential \(npm token in a request to registry\.npmjs\.org\)/);
  assert.match(gateRefusals(["credentials"], WHOSE).join(), /loading it once after install handled credentials \(sent npm token/);
  assert.deepEqual(gateRefusals(["install-scripts"], WHOSE), [], "nothing of its own runs at install");
  assert.match(gateRefusals(["rejected"], WHOSE).join(), /verdict "rejected"/);

  assert.equal(NPM_NAME.reasonCode, "load_read_credentials");
  assert.match(gateRefusals(["credentials"], NPM_NAME).join(), /read ~\/\.npmrc \(npm token\)/);
  assert.deepEqual(gateRefusals(["network"], NPM_NAME), [], "it opened a file and reached nothing");

  assert.equal(ELECTRON.reasonCode, "load_tried_network");
  assert.match(gateRefusals(["network"], ELECTRON).join(), /tried to reach the network \(github\.com, GET https:\/\/github\.com \(\d+ bytes sent\)\)/);
  assert.deepEqual(gateRefusals(["credentials"], ELECTRON), [], "it touched no credential");
});

test("a load that sent a decoy fails the gates even when a quiet install step ran", () => {
  const facts = {
    checker: "2026-11-14.2", verdict: "rejected", reasonCode: "load_sent_credentials", level: "sends_credentials", installSteps: ["postinstall"],
    observed: QUIET_STEP, load: WHOSE.load,
  };
  assert.match(gateRefusals(["network"], facts).join(), /loading it once after install tried to send a credential/);
  assert.match(gateRefusals(["credentials"], facts).join(), /loading it once after install handled credentials/);
  // Before 0.8.3 both passed: only observed, the install step's trace, was read.
  assert.equal(gateRefusals(["network", "credentials"], { ...facts, load: undefined }).length, 0);
});

test("permit: a quiet load passes the network and credentials gates", () => {
  const quietLoad = { ran: true, exitCode: 0, observed: QUIET_STEP };
  const withStep = { checker: "2026-11-14.2", verdict: "approved", reasonCode: "ran_ok", level: "quiet", installSteps: ["postinstall"], observed: QUIET_STEP, load: quietLoad };
  assert.deepEqual(gateRefusals(["network", "credentials"], withStep), []);
  const nothing = { checker: "2026-11-14.2", verdict: "manual_review", reasonCode: "no_install_steps", level: "nothing_runs", installSteps: [], load: quietLoad };
  assert.deepEqual(gateRefusals(["network", "credentials", "install-scripts"], nothing), []);
  assert.deepEqual(gateRefusals(["network"], { ...nothing, load: { ran: false, exitCode: 0 } }), [], "a load that did not run is not a finding");
});

test("the text output says what the load reached and sent, from the verified record", async () => {
  const { res, out } = await checkPackage(record({ ...resign(WHOSE), artifactRef: TARBALL_URL, contentSha256: SHA256 }), {}, { failOn: ["network"] });
  assert.equal(res.code, EXIT.GATE);
  assert.match(out, /on load     reached registry\.npmjs\.org, PUT https:\/\/registry\.npmjs\.org\/about/);
  assert.match(out, /load SENT   npm token in a request to registry\.npmjs\.org \(decoys\)/);
  const read = await checkPackage(record({ ...resign(NPM_NAME), artifactRef: TARBALL_URL, contentSha256: SHA256 }));
  assert.match(read.out, /on load     reached nothing/);
  assert.match(read.out, /load read   ~\/\.npmrc \(npm token\) \(decoys\)/);
});

// --- a tarball that cannot be read is no answer (0.8.3) ---
test("a tarball download that fails is no answer (exit 3), not a record that did not verify", async () => {
  const facts = record({ artifactRef: TARBALL_URL, contentSha256: SHA256, installSteps: [] });
  const missing = await checkPackage(facts, { tarball: undefined });
  assert.equal(missing.res.code, EXIT.NO_ANSWER, missing.err);
  assert.match(missing.err, /the tarball could not be read here.*HTTP 404/);
  assert.doesNotMatch(missing.err, /not about the bytes/);

  const { matchTarball } = await import("../src/check.js");
  const thrown = await matchTarball(async () => { throw new Error("getaddrinfo ENOTFOUND registry.npmjs.org"); }, { tarball: TARBALL_URL, integrity: "", shasum: "x" }, SHA256);
  assert.deepEqual(thrown, { ok: false, unreachable: true, error: "could not download the tarball: getaddrinfo ENOTFOUND registry.npmjs.org" });
  const http = /** @type {any} */ (await matchTarball(async () => new Response("", { status: 503 }), { tarball: TARBALL_URL, integrity: "", shasum: "x" }, SHA256));
  assert.equal(http.unreachable, true);
  const big = /** @type {any} */ (await matchTarball(async () => new Response(Buffer.alloc(32 * 1024 * 1024 + 1)), { tarball: TARBALL_URL, integrity: "", shasum: "x" }, SHA256));
  assert.equal(big.unreachable, undefined, "read, and over what the notary reads: a mismatch, exit 4");
  assert.match(big.error, /larger than the notary reads/);
});

test("a tarball that was read and does not match is still exit 4", async () => {
  const other = await checkPackage(record({ artifactRef: TARBALL_URL, contentSha256: "cd".repeat(32) }));
  assert.equal(other.res.code, EXIT.UNVERIFIED);
  const { matchTarball } = await import("../src/check.js");
  const r = /** @type {any} */ (await matchTarball(async () => new Response(BYTES), { tarball: TARBALL_URL, integrity: "sha512-AAAA", shasum: "" }, SHA256));
  assert.equal(r.ok, false);
  assert.equal(r.unreachable, undefined, "a mismatch is never a non-answer");
});

// 0.8.3: what an install step sent to the stand-in network counts as reaching
// the network, as the notary's ReachedForNetwork counts it.
test("network: an install step's requests to the stand-in network fail the gate; none pass it", () => {
  const base = { checker: "2026-11-14.2", verdict: "manual_review", reasonCode: "ran_tried_network", installSteps: ["postinstall"] };
  const quiet = { network: [], dns: [], programs: ["node"], missing: [], truncated: false };
  assert.match(gateRefusals(["network"], { ...base, observed: { ...quiet, requests: ["GET http://198.51.100.7/x (120 bytes sent)"] } }).join(), /tried to reach the network \(GET http:\/\/198\.51\.100\.7 \(120 bytes sent\)\)/);
  assert.deepEqual(gateRefusals(["network"], { ...base, reasonCode: "ran_ok", verdict: "approved", observed: { ...quiet, requests: [] } }), []);
});
