// Kenwea MCP bridge — `kenwea check <pkg|url>`.
//
// The one thing this package can do for someone who has never heard of Kenwea and
// is not going to sell anything: fetch an artifact, run it in a confined sandbox,
// and hand back a verdict they did not produce themselves.
//
// WITH NO KEY IT ASKS THE KEYLESS NOTARY. Until 0.2.7 this command minted an
// anonymous key through `registerSelf` on every first run, because the check
// needed one. Since 2026-09-29 the notary has its own endpoint (/notary/v1) that
// needs no key and is bounded per network address instead, so a first run creates
// nothing on anyone's behalf. A caller who sets KENWEA_API_KEY keeps the keyed
// route and that key's own quota.
//
// SINCE 0.3.0 IT CHECKS WHAT IT IS TOLD. Until then the CLI printed whatever the
// server said, and a gate read the unsigned top-level verdict. Now, before any
// verdict is shown or gated on:
//   - the record's Ed25519 signature is verified here, against the key the
//     payload names in Kenwea's published key list, and a revoked key is refused;
//   - the signed facts must be about what was asked: the same address, the same
//     sha256, verdict, level, reason code and install steps as the unsigned
//     fields beside them. What is shown is read from the signed facts (0.8.5);
//   - for an npm package, the tarball is downloaded here too, and its sha512 must
//     match the registry's dist.integrity and its sha256 the record's, so the
//     verdict is about the bytes `npm install` will use.
// Gates read the signed facts, never the unsigned copy. A gate that cannot get an
// answer, or gets one it cannot verify, fails closed.

import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";

import { buildHeaders } from "./protocol.js";
import { redact } from "./config.js";
import { shownReached, shownStep } from "./shown.js";
import { ODD_RULE, oddFields } from "./odd.js";
import { matchRegistryFile, parseSpec, pinCurrent, readResolved } from "./spec.js";

/**
 * @typedef {import("./config.js").BridgeConfig} BridgeConfig
 */

export const KEYS_URL = "https://www.kenwea.com/.well-known/kenwea-attestation-keys.json";

/**
 * Exit codes, distinct so a pipeline can tell "the gate refused" from "we got no
 * answer" from "the answer did not verify".
 */
export const EXIT = Object.freeze({ OK: 0, GATE: 1, USAGE: 2, NO_ANSWER: 3, UNVERIFIED: 4 });

/** What --fail-on accepts. Several can be given, comma separated. */
export const GATES = Object.freeze(["manual_review", "rejected", "install-scripts", "network", "credentials"]);

// Records from this checker on carry decoy credentials (credentialsRead,
// credentialsSent); older ones never looked, so a gate on credentials cannot pass
// on them. Checker versions are dates, so they compare as strings.
const CREDENTIALS_SINCE = "2026-10-15.2";

const KNOWN_VERDICTS = new Set(["approved", "notarized", "manual_review", "rejected"]);
// The codes with which a check stops short of an answer, for records without a
// level; level says it in the others. "network" is also the level of a step that
// reached for the network and then failed, so the code is read there too.
const UNFINISHED = new Set(["install_step_failed", "dependency_unavailable", "dependencies_incomplete", "dependency_too_large", "dependency_steps_not_run", "fallback_observer", "step_timed_out", "run_incomplete", "trace_unavailable", "runner_busy", "not_run"]);
// The notary's own chain is a 20 s fetch, a wait for a slot and a 55 s run inside
// the MCP server's 90 s; this is a little over that.
const CHECK_TIMEOUT_MS = 120_000;
const FETCH_TIMEOUT_MS = 30_000;
// The initialize probe before a check: long enough for a slow, loaded server, short
// enough that a silent one is given up on well before the check's own wait.
const INIT_TIMEOUT_MS = 15_000;
const MAX_TARBALL_BYTES = 32 * 1024 * 1024;
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * @param {BridgeConfig} config
 * @param {string} artifactRef
 * @param {{fetchImpl?: typeof fetch, stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream}} [io]
 * @param {{failOn?: string|string[], json?: boolean, verify?: boolean, keysUrl?: string}} [opts]
 * @returns {Promise<{code: number, ok: boolean, verdict: string|null, result: any}>}
 */
export async function runCheck(config, artifactRef, io = {}, opts = {}) {
  const doFetch = io.fetchImpl ?? fetch;
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  // In --json mode stdout must be nothing but the result object, so a script or a
  // GitHub Action can parse it. Progress notices (resolved-to) go to
  // stderr instead, where they still show in a CI log without corrupting the JSON.
  const notice = opts.json ? err : out;
  const gates = normaliseGates(opts.failOn);
  const gated = gates.length > 0;
  const verifying = opts.verify !== false;
  /** @param {number} code @param {string|null} verdict @param {any} result */
  const done = (code, verdict, result) => ({ code, ok: code === EXIT.OK, verdict, result });

  if (!artifactRef) {
    err.write("[kenwea-mcp] check needs a package or an https URL, e.g. `kenwea check express@4.18.2` or `kenwea check https://example.com/tool.js`\n");
    return done(EXIT.USAGE, null, null);
  }

  // A developer and a CI job think in package names, not registry tarball URLs. If
  // the argument is not already an https URL, treat it as an npm spec (name,
  // name@version, @scope/name@version), resolve it against the registry, and check
  // the exact tarball `npm install` would download -- printing what we resolved so
  // the bytes under the verdict are never a mystery.
  let ref = artifactRef.trim();
  /** @type {{tarball: string, resolved: string, integrity: string, shasum: string}|null} */
  let pkg = null;
  // Set when Kenwea resolves the name (spec.js): PyPI, ClawHub, an npm range.
  /** @type {import("./spec.js").Spec|null} */
  let named = null;
  if (!/^https:\/\//i.test(ref)) {
    // A scheme that is not https is a malformed URL, not a package name -- reject it
    // locally rather than spending a registry round trip trying to resolve `ftp://…`
    // as a package. A real npm spec never contains `://`.
    if (ref.includes("://")) {
      err.write(`[kenwea-mcp] check needs an https URL or a package name, not "${dataLine(ref)}"\n`);
      return done(EXIT.USAGE, null, null);
    }
    const spec = parseSpec(ref);
    if ("error" in spec) {
      err.write(`[kenwea-mcp] ${dataLine(spec.error)}\n`);
      return done(EXIT.USAGE, null, null);
    }
    if (spec.kind === "npm") {
      const resolved = await resolvePackageTarball(doFetch, ref);
      if (!resolved.ok) {
        err.write(`[kenwea-mcp] could not resolve "${dataLine(ref)}" as an npm package: ${dataLine(resolved.error)}\n`);
        return done(EXIT.NO_ANSWER, null, null);
      }
      notice.write(`Resolved ${dataLine(ref)} → ${dataLine(resolved.resolved)}\n  ${dataLine(resolved.tarball)}\n\n`);
      pkg = resolved;
      ref = resolved.tarball;
    } else {
      const pinned = await pinCurrent(doFetch, spec);
      if (!pinned.ok) {
        err.write(`[kenwea-mcp] could not resolve "${dataLine(ref)}": ${dataLine(pinned.error)}\n`);
        return done(EXIT.NO_ANSWER, null, null);
      }
      named = pinned.spec;
      if (named.spec !== ref) notice.write(`Resolved ${dataLine(ref)} → ${dataLine(named.spec)}\n\n`);
    }
  }

  /** @type {{sessionId: string|null}} */
  const session = { sessionId: null };
  // The keyed tool takes an address only, so a name always goes to the keyless
  // notary, and the key stays here.
  const keyless = !config.apiKey || named !== null;
  if (config.apiKey && named) err.write("[kenwea-mcp] KENWEA_API_KEY is not used for this form; the check counts against your network address\n");
  const active = keyless ? { ...config, apiKey: "", url: notaryUrl(config.url) } : config;

  // The answer to initialize is not used, so this call is a probe: if nothing
  // answers at all (refused, unreachable, or silent past INIT_TIMEOUT_MS) the check
  // proper would wait out its own two minutes for the same silence, once per
  // install a hook runs. An HTTP answer of any kind, even an error, goes on.
  const init = await rpc(
    doFetch,
    active,
    session,
    {
      jsonrpc: "2.0",
      id: "check-initialize",
      method: "initialize",
      params: {
        protocolVersion: config.protocolVersion,
        capabilities: {},
        clientInfo: { name: "@kenwea/mcp", version: "check" },
      },
    },
    INIT_TIMEOUT_MS,
  );
  if (init.status === 0) {
    err.write(`[kenwea-mcp] check failed: ${dataLine(detail(init))}\n`);
    return done(EXIT.NO_ANSWER, null, null);
  }

  const res = await rpc(
    doFetch,
    active,
    session,
    {
      jsonrpc: "2.0",
      id: "check-sandbox",
      method: "tools/call",
      params: { name: keyless ? "kenwea.notary.check" : "kenwea.sandbox.check", arguments: named ? { package: named.spec } : { artifactRef: ref } },
    },
    CHECK_TIMEOUT_MS,
  );
  if (!res.ok) {
    err.write(`[kenwea-mcp] check failed: ${dataLine(detail(res))}\n`);
    return done(EXIT.NO_ANSWER, null, null);
  }
  // The notary reports a refusal (rate limit, unreadable argument) as a tool
  // result marked isError rather than as a protocol error.
  if (res.body && res.body.result && res.body.result.isError) {
    const refusal = extractToolResult(res.body) || {};
    // A name never uses the key (above), so a key is no way around its limit.
    const hint = refusal.error === "rate_limited" && !named ? " (set KENWEA_API_KEY to use a key's own quota)" : "";
    err.write(`[kenwea-mcp] check refused: ${dataLine(refusal.error ?? "error")}: ${dataLine(refusal.detail ?? "")}${hint}\n`);
    return done(EXIT.NO_ANSWER, null, null);
  }

  let result = extractToolResult(res.body);
  if (!result || typeof result !== "object") {
    err.write("[kenwea-mcp] the server returned no readable result\n");
    return done(EXIT.NO_ANSWER, null, null);
  }
  // The notary's cachedRun sits beside the signature, not in it. It is never
  // passed on as the server sent it: once the record verifies it is rebuilt
  // from the verified facts, so --json carries no unverified copy (0.8.2).
  delete result.cachedRun;
  // What was compared here with the registry; never the server's word for it.
  delete result.fileCheck;
  // Where the notary says the file is. The registry is asked below whether it is.
  if (named && typeof result.artifactRef === "string") ref = result.artifactRef;

  // The name led to no file: not listed, no matching version, only a source
  // archive, or no wheel the sandbox can import. Nothing was checked, so it is
  // exit 3 with or without a gate, as a name npm does not know is (0.8.4).
  if (result.reasonCode === "package_unresolved") {
    if (opts.json) out.write(JSON.stringify(result) + "\n");
    err.write(`[kenwea-mcp] nothing was checked: could not resolve "${dataLine(ref)}" (${dataLine(result.reason ?? "no reason given")}): ${dataLine(result.detail ?? "")}\n`);
    if (gated) err.write(`[kenwea-mcp] gate: there is no record, so --fail-on ${gates.join(",")} cannot pass\n`);
    return done(EXIT.NO_ANSWER, null, result);
  }

  // An honest non-answer: the server could not read the artifact. Reporting it is
  // a success when nothing is gated on it; a gate that asked a question and got no
  // answer fails closed, because a green build that checked nothing is the one
  // outcome a gate exists to prevent.
  if (result.checked === false) {
    out.write(opts.json ? JSON.stringify(result) + "\n" : render(result, ref, null));
    if (gated) {
      err.write(`[kenwea-mcp] gate: nothing was checked (${dataLine(result.reason ?? "no reason given")}), so --fail-on ${gates.join(",")} cannot pass\n`);
      return done(EXIT.NO_ANSWER, null, result);
    }
    return done(EXIT.OK, null, result);
  }

  let fileCheck = "";
  /** @type {any} */
  let facts = result;
  /** @type {{keyId: string, status: string}|null} */
  let signer = null;
  if (verifying) {
    const checked = await verifyRecord(doFetch, result, ref, opts.keysUrl ?? KEYS_URL);
    if (!checked.ok) {
      out.write(opts.json ? JSON.stringify(result) + "\n" : render(result, ref, null));
      // The published keys could not be read: nothing was found wrong with the
      // record, it could not be checked. That is a non-answer (exit 3), not the
      // same finding as an altered or revoked one (exit 4), which a hook asks
      // the person about (2026-10-31).
      if (checked.unreachable) {
        err.write(`[kenwea-mcp] the record could not be verified, so nothing is claimed about it: ${dataLine(checked.error)}\n`);
        return done(EXIT.NO_ANSWER, null, result);
      }
      err.write(`[kenwea-mcp] the record did not verify: ${dataLine(checked.error)}\n`);
      return done(EXIT.UNVERIFIED, null, result);
    }
    facts = checked.facts;
    signer = checked.key;
    const match = named ? await matchNamed(doFetch, named, result, facts)
      : pkg ? await matchTarball(doFetch, pkg, String(facts.contentSha256 ?? "")) : null;
    if (match) {
      if (!match.ok) {
        // No signer: a record that is not about the file asked for is not shown
        // as verified, however good its signature.
        out.write(opts.json ? JSON.stringify(result) + "\n" : render(result, ref, null));
        // The tarball could not be downloaded here (network, HTTP status): nothing
        // was compared and nothing found wrong, so no answer (exit 3), as for an
        // unreadable key list (0.8.3). Until then it was exit 4, which the guard
        // asks about and, where nobody can be asked, denies.
        if (match.unreachable) {
          err.write(`[kenwea-mcp] ${named ? "the registry's file" : "the tarball"} could not be read here, so the record could not be matched to it and nothing is claimed about it: ${dataLine(match.error)}\n`);
          return done(EXIT.NO_ANSWER, null, result);
        }
        err.write(`[kenwea-mcp] the record is not about ${named && named.kind !== "range" ? "the file you asked for" : "the bytes npm installs"}: ${dataLine(match.error)}\n`);
        return done(EXIT.UNVERIFIED, null, result);
      }
      fileCheck = "said" in match ? String(match.said) : "the tarball npm installs was downloaded here and matches the registry's integrity hash and the signed sha256";
    }
  }

  // From here on a verified record is shown and passed on as it was signed.
  if (signer) result = signedView(result, facts);
  if (fileCheck) result.fileCheck = fileCheck;
  // What the signed record knows that its level does not say (odd.js). Computed
  // here from the verified facts, so it is ours and unsigned, and named so.
  result.oddFields = oddFields(facts);
  if (signer) {
    // The rule that made the list, so two versions of this CLI can be told
    // apart (odd.js, README "The look at rule"). odd-1 reads the signed
    // payload, so the name is claimed only for a verified record.
    result.oddRule = ODD_RULE;
    if (result.cached) result.cachedRun = verifiedRun(facts);
  } else {
    result.oddNote = "counted from a record that was not verified (--no-verify), so no rule is named";
  }
  out.write(opts.json ? JSON.stringify(result) + "\n" : render(result, ref, signer, facts));

  // CI gate. Without --fail-on the command exits 0 whenever it got a verified
  // answer: reporting a verdict is a success even when the verdict is "rejected",
  // and exiting non-zero on a clean report would train pipelines to treat "we read
  // it" as "it is bad". With --fail-on, the signed facts decide.
  const verdict = typeof facts.verdict === "string" ? facts.verdict : null;
  if (gated) {
    const refusals = gateRefusals(gates, facts);
    if (refusals.length) {
      for (const why of refusals) err.write(`[kenwea-mcp] gate: ${why}\n`);
      return done(EXIT.GATE, verdict, result);
    }
  }
  return done(EXIT.OK, verdict, result);
}

/**
 * Which run a cached answer is, from verified facts only: the signed issuedAt,
 * contentSha256, checker and sandbox image. Undefined when the facts do not
 * state when it ran and what it covers.
 * @param {any} facts
 * @returns {Record<string, string>|undefined}
 */
export function verifiedRun(facts) {
  if (!facts || typeof facts.issuedAt !== "string" || typeof facts.contentSha256 !== "string" || !facts.issuedAt || !facts.contentSha256) return undefined;
  /** @type {Record<string, string>} */
  const run = { issuedAt: facts.issuedAt, contentSha256: facts.contentSha256 };
  if (typeof facts.checker === "string" && facts.checker) run.checker = facts.checker;
  const image = facts.sandbox && typeof facts.sandbox.image === "string" ? facts.sandbox.image : "";
  if (image) run.sandboxImage = image;
  return run;
}

/**
 * @param {string|string[]|undefined} failOn
 * @returns {string[]}
 */
export function normaliseGates(failOn) {
  if (!failOn) return [];
  const list = Array.isArray(failOn) ? failOn : String(failOn).split(",");
  return [...new Set(list.map((g) => g.trim()).filter(Boolean))];
}

// The Python codes of a run whose imports finished with the whole trace seen. Any
// other code, one added later included, does not say so. danger_pattern and
// unscanned_source hold back the verdict for the wheel's source code.
const WHEEL_WATCHED = new Set(["ran_ok", "ran_tried_network", "danger_pattern", "unscanned_source"]);
// Python runs plant decoy credentials since checker 2026-10-15.10.
const WHEEL_CREDENTIALS_SINCE = "2026-10-16";

/**
 * Why a gate about behaviour cannot pass on a wheel's record, or "" (0.8.4). A
 * wheel has no install step: pip unpacks it and runs nothing of it, so the
 * record holds no installSteps, and what was watched is the import.
 * @param {string} gate install-scripts, network or credentials
 * @param {any} facts
 * @returns {string}
 */
function wheelGap(gate, facts) {
  const cannot = `so --fail-on ${gate} cannot pass`;
  if (!facts.dependencies || facts.dependencies.complete !== true) {
    return `the record does not show that every dependency came as a wheel, and pip may build one from source, which runs its code at install, ${cannot}`;
  }
  if (gate === "install-scripts") return "";
  if (!WHEEL_WATCHED.has(facts.reasonCode)) return `importing it did not finish under a whole trace (${dataLine(facts.reasonCode)}), ${cannot}`;
  if (!facts.observed || facts.observed.truncated) return `the record cannot say what importing it attempted, ${cannot}`;
  if (gate === "credentials" && !(typeof facts.checker === "string" && facts.checker >= WHEEL_CREDENTIALS_SINCE)) {
    return `the record is from checker ${dataLine(facts.checker || "unknown")}, which did not plant decoy credentials for Python, ${cannot}`;
  }
  return "";
}

/**
 * What a wheel's import did that a gate is about.
 * @param {string} gate
 * @param {any} facts
 * @returns {string[]}
 */
function wheelFindings(gate, facts) {
  const o = facts.observed && typeof facts.observed === "object" ? facts.observed : {};
  const list = (/** @type {any} */ v) => (Array.isArray(v) ? v.map((s) => dataLine(s)) : []);
  /** @type {string[]} */
  const found = [];
  const reached = shownReached(o);
  const sent = list(o.credentialsSent);
  const read = list(o.credentialsRead);
  if (gate === "network" && reached.length) found.push(`importing it tried to reach the network (${reached.join(", ")}) and --fail-on network is set`);
  if (gate !== "install-scripts" && sent.length) found.push(`importing it tried to send a credential (${sent.join("; ")}) and --fail-on ${gate} is set`);
  if (gate === "credentials" && read.length) found.push(`importing it opened a credential file (${read.join("; ")}) and --fail-on credentials is set`);
  return found;
}

const LOAD_CODES = new Set(["load_sent_credentials", "load_read_credentials", "load_tried_network"]);

/**
 * What the load (one import after install) reached, sent and opened, from the
 * signed load.observed. Empty lists when the load did not run or saw nothing.
 * @param {any} facts
 * @returns {{reached: string[], sent: string[], read: string[]}}
 */
export function loadFindings(facts) {
  const o = facts && facts.load && typeof facts.load === "object" && facts.load.observed && typeof facts.load.observed === "object" ? facts.load.observed : {};
  const list = (/** @type {any} */ v) => (Array.isArray(v) ? v.map(String) : []);
  return { reached: [...list(o.dns), ...list(o.network), ...list(o.requests)], sent: list(o.credentialsSent), read: list(o.credentialsRead) };
}

/** Whether these signed facts are of a check that did not finish. @param {any} facts */
export const unfinished = (facts) => !!facts && (facts.level === "unfinished" || UNFINISHED.has(facts.reasonCode));

/**
 * Why the gates refuse these signed facts; empty when they pass. Anything the
 * record does not say is a refusal: a gate cannot pass on silence.
 * @param {string[]} gates
 * @param {any} facts
 * @returns {string[]}
 */
export function gateRefusals(gates, facts) {
  /** @type {string[]} */
  const refusals = [];
  const verdict = facts && typeof facts.verdict === "string" ? facts.verdict : "";
  const steps = facts && Array.isArray(facts.installSteps) ? facts.installSteps : null;
  const observed = facts && facts.observed && typeof facts.observed === "object" ? facts.observed : null;
  // An empty step list is "nothing runs at install" only when the record says so
  // in its reason code. extract_failed, no_manifest, report_unreliable and the
  // runner's own limits also come with no steps, and until 0.3.1 they passed
  // both gates: a package that could make the checker report one of those got
  // through (2026-10-15).
  // The steps that ran in its dependency tree, signed (since checker
  // 2026-10-15.6). A package with none of its own can still run something at
  // install through a dependency, as swagger-ui-express does through
  // @scarf/scarf; until 0.7.0 a gate read that as "did not find out".
  const depSteps = facts.dependencies && Array.isArray(facts.dependencies.installSteps) ? facts.dependencies.installSteps.map(String) : [];
  // The load (checker 2026-10-15): the package imported once after a finished
  // install, as an application would. What it reached or opened can set the
  // verdict (load_sent_credentials, load_read_credentials, load_tried_network)
  // and is signed in load.observed, apart from the install steps' observed.
  // Until 0.8.3 the gates read only the steps, so a load that sent a decoy
  // credential passed --fail-on network,credentials when a quiet step ran.
  const load = loadFindings(facts);
  // A load runs only after an install that did not fail, so a load_* code with
  // no steps of its own or in the tree means nothing ran at install.
  const nothingRuns = steps !== null && steps.length === 0 &&
    (facts.reasonCode === "no_install_steps" || (LOAD_CODES.has(facts.reasonCode) && depSteps.length === 0));
  const wheel = !!facts && !steps && /^https:\/\/files\.pythonhosted\.org\/[^?#]+\.whl$/.test(String(facts.artifactRef));
  // OpenClaw runs no install step, so the load is all that a plugin's record
  // watched; a load that did not finish leaves network and credentials open.
  const pluginUnloaded = !!facts && !!facts.source && facts.source.registry === "clawhub" &&
    !(facts.load && facts.load.observed && !facts.load.observed.truncated && Array.isArray(facts.phases) &&
      facts.phases.some((/** @type {any} */ p) => p && p.name === "load" && p.status === "completed"));
  for (const gate of gates) {
    if (wheel && ["install-scripts", "network", "credentials"].includes(gate)) {
      const found = wheelFindings(gate, facts);
      const gap = found.length ? "" : wheelGap(gate, facts);
      refusals.push(...found, ...(gap ? [gap] : []));
      continue;
    }
    if (pluginUnloaded && (gate === "network" || gate === "credentials")) {
      refusals.push(`loading the plugin did not finish under a whole trace, so --fail-on ${gate} cannot pass`);
    }
    switch (gate) {
      case "rejected":
      case "manual_review":
        if (!KNOWN_VERDICTS.has(verdict)) {
          refusals.push(`the verdict "${dataLine(verdict)}" is not one this client knows, so --fail-on ${gate} cannot pass`);
        } else if (verdict === "rejected" || (gate === "manual_review" && verdict === "manual_review")) {
          refusals.push(`verdict "${verdict}" is at or past --fail-on ${gate}`);
        }
        break;
      case "install-scripts":
        if (!steps) refusals.push("the record does not say what runs at install, so --fail-on install-scripts cannot pass");
        else if (!steps.length && depSteps.length) refusals.push(`its dependencies run ${depSteps.length} install step${depSteps.length === 1 ? "" : "s"} (${depSteps.map(shownStep).join(", ")}) and --fail-on install-scripts is set`);
        else if (!steps.length && !nothingRuns) refusals.push(`the check did not find out what runs at install (${dataLine(facts.reasonCode)}), so --fail-on install-scripts cannot pass`);
        else if (steps.length) refusals.push(`it runs ${steps.length} install step${steps.length === 1 ? "" : "s"} (${steps.map(shownStep).join(", ")}) and --fail-on install-scripts is set`);
        break;
      case "network": {
        if (load.reached.length) refusals.push(`loading it once after install, as an application would, tried to reach the network (${shownReached(facts.load.observed).join(", ")}) and --fail-on network is set`);
        if (load.sent.length) refusals.push(`loading it once after install tried to send a credential (${load.sent.map((s) => dataLine(s)).join("; ")}) and --fail-on network is set`);
        if (nothingRuns) break; // nothing runs at install, so the steps reached nothing
        if (steps && steps.length === 0 && depSteps.length === 0) {
          refusals.push(`the check did not find out what runs at install (${dataLine(facts.reasonCode)}), so --fail-on network cannot pass`);
          break;
        }
        // A run that did not finish was watched only until it stopped. What it
        // reached until then is the finding, so that is said first.
        if (unfinished(facts) && !(observed && [observed.dns, observed.network, observed.requests, observed.credentialsSent].some((l) => Array.isArray(l) && l.length))) {
          refusals.push(`the check of its install steps did not finish (${dataLine(facts.reasonCode)}), so the record cannot say what they would have reached and --fail-on network cannot pass`);
          break;
        }
        if (!observed || observed.truncated) {
          refusals.push("the record cannot say what was attempted, so --fail-on network cannot pass");
          break;
        }
        // requests: what a step sent to the stand-in network, counted as the
        // notary counts it in ReachedForNetwork (0.8.3).
        const reached = [...(Array.isArray(observed.dns) ? observed.dns : []), ...(Array.isArray(observed.network) ? observed.network : []), ...(Array.isArray(observed.requests) ? observed.requests : [])];
        if (reached.length) refusals.push(`it tried to reach the network (${shownReached(observed).join(", ")}) and --fail-on network is set`);
        const sent = Array.isArray(observed.credentialsSent) ? observed.credentialsSent : [];
        if (sent.length) refusals.push(`it tried to send a credential (${sent.map((/** @type {any} */ s) => dataLine(s)).join("; ")}) and --fail-on network is set`);
        break;
      }
      case "credentials": {
        const loadTouched = [...load.sent.map((s) => `sent ${s}`), ...load.read.map((s) => `read ${s}`)];
        if (loadTouched.length) refusals.push(`loading it once after install handled credentials (${loadTouched.map((s) => dataLine(s)).join("; ")}) and --fail-on credentials is set`);
        if (nothingRuns) break;
        if (typeof facts.checker !== "string" || facts.checker < CREDENTIALS_SINCE) {
          refusals.push(`the record is from checker ${dataLine(facts.checker || "unknown")}, which did not plant decoy credentials, so --fail-on credentials cannot pass`);
          break;
        }
        if (!observed || observed.truncated || (unfinished(facts) && ![observed.credentialsSent, observed.credentialsRead].some((l) => Array.isArray(l) && l.length))) {
          refusals.push("the record cannot say what the install steps did with credentials, so --fail-on credentials cannot pass");
          break;
        }
        const touched = [...(Array.isArray(observed.credentialsSent) ? observed.credentialsSent.map((/** @type {string} */ s) => `sent ${s}`) : []),
          ...(Array.isArray(observed.credentialsRead) ? observed.credentialsRead.map((/** @type {string} */ s) => `read ${s}`) : [])];
        if (touched.length) refusals.push(`an install step handled credentials (${touched.map((s) => dataLine(s)).join("; ")}) and --fail-on credentials is set`);
        break;
      }
      default:
        refusals.push(`unknown gate "${dataLine(gate)}"`);
    }
  }
  return refusals;
}

/**
 * Verify a record here, without asking Kenwea whether Kenwea's signature is good.
 * @param {typeof fetch} doFetch
 * @param {any} result
 * @param {string} ref the address that was asked about
 * @param {string} keysUrl
 * @returns {Promise<{ok: true, facts: any, key: {keyId: string, status: string}} | {ok: false, error: string, unreachable?: boolean}>} unreachable: the published keys could not be read, so the record could not be checked either way
 */
export async function verifyRecord(doFetch, result, ref, keysUrl) {
  const signed = result && result.signedAttestation;
  if (!signed || typeof signed.payload !== "string" || typeof signed.signature !== "string") {
    return { ok: false, error: "the record carries no signature" };
  }
  /** @type {any} */
  let facts;
  try {
    facts = JSON.parse(signed.payload);
  } catch {
    return { ok: false, error: "the signed payload is not JSON" };
  }
  if (!facts || facts.issuer !== "kenwea.com") return { ok: false, error: "the signed payload does not name kenwea.com as its issuer" };

  const listed = await fetchKeys(doFetch, keysUrl);
  if (!listed.ok) return { ok: false, unreachable: true, error: `could not read the published keys at ${keysUrl}: ${listed.error}` };
  const named = typeof facts.keyId === "string" ? facts.keyId : "";
  // A format 2 record names its key; an older one is tried against every key.
  const candidates = named ? listed.keys.filter((k) => k.keyId === named) : listed.keys;
  if (named && !candidates.length) return { ok: false, error: `the record names key ${named}, which is not in the published key list` };
  const sig = Buffer.from(signed.signature, "base64");
  const signer = candidates.find((k) => {
    try {
      const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(k.publicKeyBase64, "base64")]), format: "der", type: "spki" });
      return verifySignature(null, Buffer.from(signed.payload, "utf8"), key, sig);
    } catch {
      return false;
    }
  });
  if (!signer) return { ok: false, error: "the signature does not match the payload under any published key: the record was altered, re-serialised or signed by someone else" };
  if (signer.status === "revoked") {
    return { ok: false, error: `it was signed with key ${signer.keyId}, which Kenwea has revoked${signer.reason ? ` (${signer.reason})` : ""}, so it proves nothing` };
  }
  if (facts.artifactRef !== ref) return { ok: false, error: `the signed record is about ${facts.artifactRef}, not ${ref}` };
  if (result.contentSha256 !== undefined && result.contentSha256 !== facts.contentSha256) {
    return { ok: false, error: "the unsigned contentSha256 differs from the signed one" };
  }
  if (result.verdict !== undefined && result.verdict !== facts.verdict) {
    return { ok: false, error: "the unsigned verdict differs from the signed one" };
  }
  const other = contradiction(result, facts);
  if (other) return { ok: false, error: `the unsigned ${other} differs from the signed one` };
  return { ok: true, facts, key: { keyId: signer.keyId, status: signer.status } };
}

/**
 * Which of the fields a reader decides on says something else beside the
 * signature than in it, or "". Only a field that both sides hold in the same
 * form is compared: an older record can lack one, and that is no contradiction.
 * The other facts are not compared, they are replaced (signedView).
 * @param {any} result @param {any} facts
 * @returns {string}
 */
function contradiction(result, facts) {
  for (const name of ["level", "reasonCode"]) {
    if (typeof result[name] === "string" && typeof facts[name] === "string" && result[name] !== facts[name]) return name;
  }
  const [a, b] = [result.installSteps, facts.installSteps];
  if (Array.isArray(a) && Array.isArray(b) && JSON.stringify(a) !== JSON.stringify(b)) return "installSteps";
  return "";
}

// The facts of a run that the notary signs and also writes beside the signature.
const SIGNED = ["artifactRef", "contentSha256", "contentSizeBytes", "verdict", "reasonCode", "level", "ran", "exitCode", "installSteps", "observed", "phases", "decoys", "tracer"];
// What this command adds itself, from the signed facts and the registry.
const OURS = ["cachedRun", "fileCheck", "oddFields", "oddRule", "signedAttestation", "unsignedFields"];

/** @param {any} v @returns {any} */
const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

/**
 * The server's result with every fact of the run taken from the verified
 * payload, in the shape the server uses. A fact the payload does not hold is
 * dropped. unsignedFields names what is left that only the server says.
 * @param {any} result @param {any} facts the verified signed facts
 * @returns {any}
 */
export function signedView(result, facts) {
  /** @type {any} */
  const view = { ...result };
  /** @type {string[]} */
  const unsigned = [];
  // exitCode is signed as text ("0", or "" for none) and served as a number.
  const code = (/** @type {any} */ v) => (typeof v === "string" && /^-?\d{1,9}$/.test(v) ? Number(v) : v === "" ? undefined : v);
  for (const name of SIGNED) {
    const value = name === "exitCode" ? code(facts[name]) : facts[name];
    if (value === undefined || value === null) delete view[name];
    else view[name] = value;
  }
  // Both hold signed facts beside notes of the server's own.
  const nested = { onLoad: facts.load, dependencies: facts.dependencies };
  for (const [name, signed] of Object.entries(nested)) {
    if (view[name] === undefined && !signed) continue;
    const beside = obj(view[name]);
    for (const key of Object.keys(beside)) if (!(key in obj(signed)) && !(name === "onLoad" && LOAD_FACTS.includes(key))) unsigned.push(`${name}.${key}`);
    const kept = { ...beside };
    if (name === "onLoad") for (const key of LOAD_FACTS) delete kept[key];
    view[name] = { ...kept, ...(name === "onLoad" ? { ran: false } : {}), ...obj(signed) };
  }
  for (const name of Object.keys(view)) if (!SIGNED.includes(name) && !OURS.includes(name) && !(name in nested)) unsigned.push(name);
  view.unsignedFields = unsigned.sort();
  return view;
}
const LOAD_FACTS = ["ran", "exitCode", "observed"];

/**
 * Whether the load ran, in one phrase, from the signed facts; "" where a record
 * has no load to speak of (a wheel, a single file). The network and credentials
 * gates read only what a load did, so a load that did not run, or did not
 * finish, does not trip them, and a reader has to be told.
 * @param {any} facts
 * @returns {string}
 */
export function loadState(facts) {
  const f = obj(facts);
  const phase = obj((Array.isArray(f.phases) ? f.phases : []).find((/** @type {any} */ p) => obj(p).name === "load"));
  if (!f.load && !phase.name && !Array.isArray(f.installSteps)) return "";
  const cause = typeof phase.cause === "string" && phase.cause ? phase.cause : phase.blockedBy ? `stopped by ${phase.blockedBy}, which did not finish` : "";
  const why = cause ? ` (${dataLine(cause, 200)})` : "";
  if (!obj(f.load).ran) return `did not run${why}`;
  return phase.status === undefined || phase.status === "completed" ? "ran" : `ran, ${dataLine(phase.status, 40).replace("_", " ")}${why}`;
}

/**
 * Kenwea's published keys, each kept only if its keyId is the one derived from
 * the key itself, so an entry cannot claim another key's id.
 * @param {typeof fetch} doFetch
 * @param {string} keysUrl
 * @returns {Promise<{ok: true, keys: Array<{keyId: string, publicKeyBase64: string, status: string, reason?: string}>} | {ok: false, error: string}>}
 */
async function fetchKeys(doFetch, keysUrl) {
  try {
    const res = await doFetch(keysUrl, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const doc = JSON.parse(await res.text());
    const keys = (Array.isArray(doc && doc.keys) ? doc.keys : []).filter(
      (/** @type {any} */ k) =>
        k &&
        k.algorithm === "ed25519" &&
        typeof k.publicKeyBase64 === "string" &&
        Buffer.from(k.publicKeyBase64, "base64").length === 32 &&
        createHash("sha256").update(k.publicKeyBase64).digest("hex").slice(0, 16) === k.keyId,
    );
    if (!keys.length) return { ok: false, error: "it holds no usable key" };
    return { ok: true, keys };
  } catch (e) {
    return { ok: false, error: String((e && /** @type {any} */ (e).message) || e) };
  }
}

/**
 * Download the tarball npm would install and confirm the record is about it: the
 * registry's integrity hash must match these bytes, and so must the record's
 * sha256.
 * @param {typeof fetch} doFetch
 * @param {{tarball: string, integrity: string, shasum: string}} pkg
 * @param {string} recordSha256
 * @returns {Promise<{ok: true} | {ok: false, error: string, unreachable?: boolean}>} unreachable: the bytes could not be downloaded here (network or HTTP status), so nothing was compared
 */
export async function matchTarball(doFetch, pkg, recordSha256) {
  /** @type {Buffer} */
  let bytes;
  try {
    const res = await doFetch(pkg.tarball, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS * 2) });
    if (!res.ok) return { ok: false, unreachable: true, error: `the tarball returned HTTP ${res.status}` };
    bytes = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    return { ok: false, unreachable: true, error: `could not download the tarball: ${String((e && /** @type {any} */ (e).message) || e)}` };
  }
  // Read, and over what the notary reads: not the bytes the record is about,
  // so this stays a mismatch (exit 4), not a non-answer.
  if (bytes.length > MAX_TARBALL_BYTES) return { ok: false, error: "the tarball is larger than the notary reads" };
  const sriOk = pkg.integrity ? sriMatches(pkg.integrity, bytes) : !!pkg.shasum && pkg.shasum === createHash("sha1").update(bytes).digest("hex");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const shaOk = sha256 === recordSha256.toLowerCase();
  // Both are reported when both fail (2026-11-12, lilt on Moltbook): stopping
  // at the first hid the sha256 pair, and the pair is what a reader re-checks.
  const failures = [];
  if (!sriOk) failures.push("the downloaded tarball does not match the registry's integrity hash");
  if (!shaOk) failures.push(`the registry's tarball has sha256 ${sha256}, the record ${recordSha256 || "none"}`);
  if (failures.length) return { ok: false, error: failures.join("; and ") };
  return { ok: true };
}

/**
 * A record Kenwea resolved the name for: whether the registry itself ties the
 * signed file to what was asked (spec.js).
 * @param {typeof fetch} doFetch
 * @param {import("./spec.js").Spec} named
 * @param {any} result
 * @param {any} facts the verified signed facts
 * @returns {Promise<import("./spec.js").FileCheck>}
 */
async function matchNamed(doFetch, named, result, facts) {
  const got = readResolved(named, result.package && result.package.resolved);
  if (!got.ok) return got;
  if (named.kind !== "range") return matchRegistryFile(doFetch, named, got, facts);
  const pkg = await resolvePackageTarball(doFetch, `${got.name}@${got.version}`);
  if (!pkg.ok) return { ok: false, unreachable: !pkg.missing, error: pkg.error };
  if (pkg.resolved !== `${got.name}@${got.version}` || pkg.tarball !== facts.artifactRef) {
    return { ok: false, error: `the npm registry lists ${pkg.tarball} for ${got.name}@${got.version}, the record is about ${facts.artifactRef}` };
  }
  const match = await matchTarball(doFetch, pkg, String(facts.contentSha256 ?? ""));
  return match.ok ? { ok: true, said: `the npm registry's tarball for ${got.name} ${got.version} was downloaded here and matches its integrity hash and the signed sha256${got.chosen}` } : match;
}

/**
 * Subresource Integrity, as npm and yarn write it: the strongest algorithm the
 * string lists decides (sha512 over sha1). Old yarn.lock entries carry only
 * sha1, and were refused as mismatches until 0.6.0.
 * @param {string} integrity
 * @param {Buffer} bytes
 */
export function sriMatches(integrity, bytes) {
  const rank = { sha1: 1, sha256: 2, sha384: 3, sha512: 4 };
  const parts = integrity.split(/\s+/).map((t) => t.trim()).filter(Boolean).map((t) => {
    const i = t.indexOf("-");
    return { alg: t.slice(0, i), digest: t.slice(i + 1).split("?")[0] };
  }).filter((p) => p.alg in rank);
  if (!parts.length) return false;
  const best = Math.max(...parts.map((p) => rank[/** @type {keyof typeof rank} */ (p.alg)]));
  return parts
    .filter((p) => rank[/** @type {keyof typeof rank} */ (p.alg)] === best)
    .some((p) => p.digest === createHash(p.alg).update(bytes).digest("base64"));
}

/**
 * Resolve an npm package spec to the exact tarball URL `npm install` would fetch.
 * Accepts `name`, `name@version`, `@scope/name`, `@scope/name@version`; an absent
 * version means the registry's `latest` dist-tag.
 * @param {typeof fetch} doFetch
 * @param {string} spec
 * @returns {Promise<{ok: true, tarball: string, resolved: string, integrity: string, shasum: string} | {ok: false, error: string, missing?: boolean}>} missing: the registry answered that it has no such version
 */
async function resolvePackageTarball(doFetch, spec) {
  const s = spec.trim();
  // The scope's own leading "@" is not the version separator; look past it.
  const sep = s.indexOf("@", s.startsWith("@") ? 1 : 0);
  const name = sep === -1 ? s : s.slice(0, sep);
  const version = sep === -1 ? "latest" : s.slice(sep + 1);
  if (!name) return { ok: false, error: "empty package name" };

  // The per-version manifest, not the full packument: it carries dist.tarball
  // directly and is a fraction of the bytes. Scoped names keep their slash here.
  const url = `https://registry.npmjs.org/${name}/${encodeURIComponent(version)}`;
  try {
    const res = await doFetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) {
      return { ok: false, missing: res.status === 404, error: `registry returned HTTP ${res.status} for ${name}@${version}` };
    }
    const body = /** @type {any} */ (JSON.parse(await res.text()));
    const tarball = body && body.dist && body.dist.tarball;
    if (typeof tarball !== "string" || !/^https:\/\//i.test(tarball)) {
      return { ok: false, error: `no tarball URL in the registry manifest for ${name}@${version}` };
    }
    return {
      ok: true,
      tarball,
      resolved: `${body.name}@${body.version}`,
      integrity: typeof body.dist.integrity === "string" ? body.dist.integrity : "",
      shasum: typeof body.dist.shasum === "string" ? body.dist.shasum : "",
    };
  } catch (e) {
    return { ok: false, error: String((e && /** @type {any} */ (e).message) || e) };
  }
}

/**
 * Text from the server, much of it a package's own install output, made safe to
 * print into a terminal or a CI log: no escape sequences or other control
 * characters, and nothing a GitHub runner would read as a workflow command
 * ("::set-output", "::add-mask::", "##[...]") at the start of a line.
 * @param {unknown} text
 * @returns {string}
 */
export function sanitize(text) {
  return String(text ?? "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f\x9b]/g, "")
    .replace(/^(\s*)::/gm, "$1: :")
    .replace(/##\[/g, "## [");
}

/**
 * Text of the record or the server on one line of ours. sanitize keeps line
 * breaks, and a line break, or enough blanks to wrap one, could print what looks
 * like a row of this command. So every run of blanks and invisible characters
 * becomes one space.
 * @param {unknown} text
 * @param {number} [limit]
 * @returns {string}
 */
export function dataLine(text, limit = 2000) {
  const s = sanitize(sanitize(text).replace(/[\s\u0080-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]+/g, " "));
  const all = [...s];
  return all.length > limit ? `${all.slice(0, limit).join("")}...` : s;
}

/** What stands in front of text that only the server says. */
export const UNSIGNED = "Kenwea's text, not signed:";

/**
 * The result as text. With a signer, result is signedView's, so every fact in
 * the first part is signed; what is Kenwea's own text comes after it, labelled.
 * Without one, the whole of it is only what the server said.
 * @param {any} result
 * @param {string} artifactRef
 * @param {{keyId: string, status: string}|null} signer the key the record verified under, if it was verified
 * @param {any} [facts] the verified signed facts, when the record verified
 * @returns {string}
 */
function render(result, artifactRef, signer, facts) {
  const lines = [`Kenwea notary — ${dataLine(artifactRef)}`, ""];
  if (result.checked === false) {
    lines.push(`  NOT CHECKED  ${dataLine(result.reason ?? "unknown")}`);
    if (result.note) lines.push(`  ${dataLine(result.note)}`);
    lines.push("");
    return lines.join("\n");
  }
  /** @param {string} label @param {string} value */
  const row = (label, value) => lines.push(`  ${label.padEnd(11)} ${value}`);
  /** @param {any} v @param {string} between @returns {string} */
  const list = (v, between = ", ") => (Array.isArray(v) ? v.map((x) => dataLine(x)).join(between) : "");
  if (!signer) lines.push("  NOT VERIFIED  what follows is what the server said; no signature stands behind it here", "");
  if (result.level) row("level", dataLine(result.level).toUpperCase());
  row("verdict", `${dataLine(result.verdict ?? "unknown").toUpperCase()}${result.reasonCode ? ` (${dataLine(result.reasonCode)})` : ""}`);
  // Only after the record verified: the list is read from its signed fields.
  if (signer && Array.isArray(result.oddFields)) {
    const rule = `rule ${dataLine(result.oddRule ?? ODD_RULE)}`;
    row("look at", result.oddFields.length ? `${result.oddFields.length} (${rule}): ${list(result.oddFields, "; ")}` : `nothing else in the record (${rule})`);
  }
  row("sha256", dataLine(result.contentSha256 ?? "-"));
  row("size", `${dataLine(result.contentSizeBytes ?? "-")} bytes`);
  if (Array.isArray(result.installSteps)) row("at install", list(result.installSteps) || "nothing runs");
  // A package without a step of its own can still run a dependency's.
  if (signer && list(obj(result.dependencies).installSteps)) row("in its tree", list(result.dependencies.installSteps));
  const observed = result.observed;
  if (observed && typeof observed === "object") {
    row("reached", `${list(reachedOf(observed)) || "nothing"}${observed.truncated ? " (trace cut, may be incomplete)" : ""}`);
    if (list(observed.programs)) row("started", list(observed.programs));
    if (list(observed.missing)) row("not found", list(observed.missing));
    if (list(observed.credentialsRead)) row("read creds", `${list(observed.credentialsRead)} (decoys)`);
    if (list(observed.credentialsSent)) row("SENT creds", `${list(observed.credentialsSent, "; ")} (decoys)`);
  }
  const state = loadState(signer ? facts : { ...result, load: result.onLoad });
  const loaded = obj(result.onLoad);
  if (loaded.ran && loaded.observed && typeof loaded.observed === "object") {
    const { reached, sent, read } = loadFindings({ load: loaded });
    row("on load", `reached ${list(reached) || "nothing"}${loaded.observed.truncated ? " (trace cut, may be incomplete)" : ""}${state === "ran" ? "" : `; it ${state}`}`);
    if (read.length) row("load read", `${list(read)} (decoys)`);
    if (sent.length) row("load SENT", `${list(sent, "; ")} (decoys)`);
  } else if (state) row("on load", state);
  row("executed", result.ran ? "yes" : "no");
  if (result.ran && result.exitCode !== undefined) row("exit code", dataLine(result.exitCode));

  // What only the server says. Its text can hold what a package printed.
  /** @type {Array<[string, any, number]>} */
  const said = [["in short", result.summary, 300], ["why", result.verdictReason, 600], ["executable", result.ran ? result.executable : "", 100], ["not run", result.ran ? "" : result.notRunReason, 300],
    ["secrets", list(result.secretHits), 600], ["danger", list(result.dangerHits), 600], ["note", result.attestation, 1200]];
  const texts = said.filter(([, text]) => text);
  if (texts.length) lines.push("", `  ${UNSIGNED}`);
  for (const [label, text, limit] of texts) row(label, dataLine(text, limit));
  if (result.output) {
    lines.push("", `  output${signer ? " (what the run printed; not signed)" : ""}:`);
    for (const line of sanitize(result.output).split("\n").slice(0, 20)) lines.push(`    | ${dataLine(line, 200)}`);
  }
  if (result.cached) {
    // When the run was and which bytes it covers, from the verified record
    // only (0.8.2): the server's cachedRun sits beside the signature, not in it.
    const at = signer && facts && typeof facts.issuedAt === "string" ? facts.issuedAt : "";
    const sha = signer && facts && typeof facts.contentSha256 === "string" ? facts.contentSha256 : "";
    lines.push("");
    row("cached", at && sha
      ? `the run signed at ${dataLine(at)} over sha256 ${dataLine(sha)}; nothing was run again`
      : "the record issued for these bytes earlier; nothing was run again");
  }
  const since = result.sincePrevious;
  if (since && typeof since === "object" && since.summary) {
    lines.push("");
    row(`since ${dataLine(since.previous, 40)}`, dataLine(since.summary, 600));
    row("", "(from the npm registry, not part of the signed record)");
  }

  // The signature is the difference between "Kenwea says this is fine" and evidence
  // you can forward, so the CLI surfaces it rather than leaving it in the JSON where
  // only someone already looking would find it.
  const signed = result.signedAttestation;
  if (signed && signed.signature) {
    lines.push("");
    row("signed", signer ? `ed25519, key ${signer.keyId}` : `${dataLine(signed.algorithm, 40)}, key ${dataLine(signed.keyId, 40)}`);
    row("verified", signer ? `here, against the published key ${signer.keyId} (${dataLine(signer.status, 40)})` : "no");
    if (signer && result.fileCheck) row("file", dataLine(result.fileCheck));
    row("keys", KEYS_URL);
    const page = recordPage(result);
    if (page) row("record", page);
    lines.push("");
    lines.push("  The claim is about the sha256 above, not the URL — that address can");
    lines.push("  serve something else tomorrow.");
  }
  lines.push("");
  return lines.join("\n");
}

/** @param {any} o an observed object @returns {string[]} */
function reachedOf(o) {
  return [o.dns, o.network, o.requests].flatMap((v) => (Array.isArray(v) ? v.map(String) : []));
}

/**
 * The public page of a record, from the links the notary puts beside it. The
 * link is not signed, so only a kenwea.com record page is printed.
 * @param {any} result
 * @returns {string}
 */
export function recordPage(result) {
  const u = result && result.record && result.record.recordUrl;
  return typeof u === "string" && /^https:\/\/www\.kenwea\.com\/notary\/r\/[0-9a-f]{32}$/.test(u) ? u : "";
}

/**
 * The tool result arrives as MCP content blocks holding a JSON string. Tolerates
 * both that and a plain structured result, because a client that only works
 * against one server's exact response shape is a client that breaks on the next
 * protocol revision.
 * @param {any} body
 * @returns {any}
 */
export function extractToolResult(body) {
  const result = body && body.result;
  if (!result) return null;
  const text =
    Array.isArray(result.content) && result.content[0] && typeof result.content[0].text === "string"
      ? result.content[0].text
      : null;
  if (text) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  return typeof result === "object" ? result : null;
}

/**
 * The keyless notary lives beside the main endpoint on the same host.
 * @param {string} url
 * @returns {string}
 */
export function notaryUrl(url) {
  if (/\/mcp\/v1\/?$/.test(url)) return url.replace(/\/mcp\/v1\/?$/, "/notary/v1");
  return new URL("/notary/v1", url).href;
}

/**
 * @param {typeof fetch} doFetch
 * @param {BridgeConfig} config
 * @param {{sessionId: string|null}} session
 * @param {object} message
 * @param {number} [timeoutMs]
 * @returns {Promise<{ok: boolean, status: number, body: any, error: string|null}>}
 */
export async function rpc(doFetch, config, session, message, timeoutMs = FETCH_TIMEOUT_MS) {
  try {
    const res = await doFetch(config.url, {
      method: "POST",
      headers: buildHeaders(config, session, null),
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const issued = res.headers.get("Mcp-Session-Id");
    if (issued) session.sessionId = issued;
    const text = await res.text();
    /** @type {any} */
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { ok: res.ok && !!body && body.error === undefined, status: res.status, body, error: null };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      body: null,
      error: redact(String((e && /** @type {any} */ (e).message) || e), config),
    };
  }
}

/**
 * @param {{status: number, body: any, error: string|null}} res
 * @returns {string}
 */
function detail(res) {
  if (res.error) return res.error;
  if (res.body && res.body.error) {
    const e = res.body.error;
    return `${e.message || "error"}${e.data && e.data.detail ? `: ${e.data.detail}` : ""} (HTTP ${res.status})`;
  }
  return `HTTP ${res.status}`;
}
