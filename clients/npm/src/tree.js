// Kenwea MCP bridge: `kenwea check-tree [lockfile]` (0.5.0; pnpm and yarn 0.6.0;
// through the direct dependencies 0.7.0).
//
// A whole dependency tree in one call. The lockfile is read HERE, and only the
// packages it says run something at install (hasInstallScript, usually a few
// percent) and the project's own direct dependencies (0.7.0, directs.js) are
// sent to the notary; the names of the rest never leave this machine. The tree
// is checked through the direct dependencies, so a step runs under the package
// that pulled it in, as it does in the project; a package under one comes back
// "covered" and that dependency's record answers for it. Each one comes back with its stored signed record, or queued for a
// background check. Every record is verified here exactly as `check` verifies
// one: the signature under the key it names, refusing a revoked key, and the
// tarball npm installs matched against the lockfile's integrity and the
// record's sha256. Gates read the signed facts. A queued package has no record
// yet, so a gate cannot pass on it: --wait polls until it has one.

import { readFile, access } from "node:fs/promises";
import { dirname, join } from "node:path";

import { readDirects } from "./directs.js";
import { NPM_NAME, SEMVER, askedByAddress, cutReference, leftOutWords, leftReason, notFromNpm, npmTarball, lockEntries, otherBytes } from "./leftout.js";
import { cutPnpmKey, isPnpmLock, pnpmDocuments, pnpmKey, pnpmLine } from "./pnpmlock.js";

import { EXIT, KEYS_URL, UNSIGNED, dataLine, extractToolResult, gateRefusals, loadState, matchTarball, normaliseGates, notaryUrl, rpc, unfinished, verifyRecord } from "./check.js";

/**
 * @typedef {import("./config.js").BridgeConfig} BridgeConfig
 */

const POLL_MS = 30_000;

/**
 * The packages of a package-lock.json (lockfileVersion 2 to 4).
 * @param {string} text
 * @returns {{ok: true, all: number, runs: Array<{name: string, version: string, resolved: string, integrity: string}>} | {ok: false, error: string}}
 */
export function readLockfile(text) {
  /** @type {any} */
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: "not JSON" };
  }
  if (!doc || typeof doc !== "object" || !doc.packages || !(doc.lockfileVersion >= 2)) {
    return { ok: false, error: `lockfileVersion ${doc && doc.lockfileVersion} has no hasInstallScript flags; regenerate it with npm 7 or later (npm install --package-lock-only)` };
  }
  const seen = new Set();
  const runs = [];
  let all = 0;
  for (const [key, p] of Object.entries(doc.packages)) {
    const at = key.lastIndexOf("node_modules/");
    if (!key || at < 0 || !p || p.link || !p.version) continue;
    const name = typeof p.name === "string" && p.name ? p.name : key.slice(at + "node_modules/".length);
    const id = `${name}@${p.version}`;
    if (seen.has(id)) continue;
    seen.add(id);
    all++;
    if (p.hasInstallScript === true) {
      runs.push({ name, version: String(p.version), resolved: typeof p.resolved === "string" ? p.resolved : "", integrity: typeof p.integrity === "string" ? p.integrity : "" });
    }
  }
  return { ok: true, all, runs };
}

const NPM_MAX_LOCKFILE_VERSION = 4; // the newest npm writes: 3 with a record of the project's own patches

/** @typedef {import("./leftout.js").LeftOut} LeftOut */

/** @param {string} s */
function unquote(s) {
  s = s.trim();
  if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0]) return s.slice(1, -1);
  return s;
}

/**
 * The packages section of one pnpm-lock.yaml document in block YAML (v5, v6, v9).
 * @param {string} text
 * @param {Map<string, LeftOut>} leftOut what is not checked is added here
 * @returns {Array<{name: string, version: string, resolved: string, integrity: string, runs: boolean | undefined}>}
 */
function pnpmYamlEntries(text, leftOut) {
  const lines = text.split(/\r?\n/);
  const version = unquote(lines[0].slice("lockfileVersion:".length));
  const flags = !version.startsWith("9");
  /** @type {Array<{name: string, version: string, resolved: string, integrity: string, runs: boolean | undefined}>} */
  const entries = [];
  const seen = new Map();
  let inPackages = false;
  let cur = -1;
  /** @type {LeftOut | undefined} */
  let left;
  for (const line of lines) {
    if (line && line[0] !== " " && line[0] !== "#") {
      inPackages = line.trim() === "packages:";
      cur = -1;
      left = undefined;
      continue;
    }
    if (!inPackages) continue;
    const text = pnpmLine(line.trimEnd());
    if (/^  [^ #]/.test(text)) {
      cur = -1;
      left = undefined;
      const kv = cutPnpmKey(text.slice(2));
      const p = kv && pnpmKey(version, kv[0]);
      if (!p) continue; // pnpmDocuments refused such a file
      const { name, version: ver, reason } = p;
      if (reason) {
        left = leftOut.get(`${name}@${ver}`) ?? { name, reason, ...(flags ? { runs: false } : {}) };
        leftOut.set(`${name}@${ver}`, left);
      }
      if (reason || !name) continue;
      const id = `${name}@${ver}`;
      if (seen.has(id)) { cur = seen.get(id); continue; }
      entries.push({ name, version: ver, resolved: "", integrity: "", runs: flags ? false : undefined });
      cur = entries.length - 1;
      seen.set(id, cur);
      continue;
    }
    const builds = flags && text === "    requiresBuild: true";
    if (left && flags) {
      if (builds) left.runs = true;
      if (!left.name && text.startsWith("    name: ")) left.name = unquote(text.slice(10));
    }
    if (cur < 0) continue;
    if (builds) entries[cur].runs = true;
    const integ = /^ {4}(?:resolution:| ).*integrity: (sha512-[A-Za-z0-9+/=]+)/.exec(text);
    if (integ) entries[cur].integrity = integ[1];
  }
  return entries;
}

/**
 * Every document of a pnpm-lock.yaml, or a refusal (pnpmlock.js).
 * @param {string} text
 * @returns {ReturnType<typeof readAnyLockfile>}
 */
function readPnpmLock(text) {
  const read = pnpmDocuments(text);
  if (!read.ok) return read;
  /** @type {Map<string, {name: string, version: string, resolved: string, integrity: string, runs: boolean | undefined}>} */
  const entries = new Map();
  /** @type {Map<string, LeftOut>} */
  const leftOut = new Map();
  for (const d of read.docs) if (!("yaml" in d)) for (const [id, l] of d.leftOut) leftOut.set(id, l);
  for (const e of read.docs.flatMap((d) => ("yaml" in d ? pnpmYamlEntries(d.yaml, leftOut) : d.entries))) {
    const before = entries.get(`${e.name}@${e.version}`);
    if (!before) entries.set(`${e.name}@${e.version}`, e);
    else if (e.integrity) before.integrity = e.integrity;
  }
  return { ok: true, format: "pnpm-lock.yaml", entries: [...entries.values()], leftOut: [...leftOut.values()] };
}

/**
 * Any lockfile (0.6.0): a package-lock.json, a pnpm-lock.yaml (v5, v6, v9, v13)
 * or a yarn.lock (v1, berry). Entries the lockfile does not mark as running
 * something or not (pnpm v9 and v13, yarn) come back with runs undefined, to be
 * asked of the npm registry from this machine; never of Kenwea. leftOut holds what
 * is not checked, with the reason (leftout.js).
 * @param {string} text
 * @param {string} [packageJson] the package.json beside a package-lock.json
 * @returns {{ok: true, format: string, entries: Array<{name: string, version: string, resolved: string, integrity: string, runs: boolean | undefined}>, leftOut: LeftOut[]} | {ok: false, error: string}}
 */
export function readAnyLockfile(text, packageJson) {
  const t = text.replace(/^\uFEFF/, "").trim().replace(/^---\s*/, "");
  /** @type {Map<string, LeftOut>} */
  const leftOut = new Map();
  if (/^(<<<<<<<|>>>>>>>) /m.test(t)) return { ok: false, error: "the lockfile holds an unfinished git merge, so nothing in it was checked" };
  if (isPnpmLock(t)) return readPnpmLock(text);
  if (t.startsWith("{")) {
    let doc;
    try {
      doc = JSON.parse(text);
    } catch (e) {
      return { ok: false, error: "not JSON" };
    }
    if (doc && !(doc.lockfileVersion <= NPM_MAX_LOCKFILE_VERSION) && doc.lockfileVersion !== undefined) {
      return { ok: false, error: `lockfileVersion ${doc.lockfileVersion} is newer than the package-lock.json versions this reads (2 to ${NPM_MAX_LOCKFILE_VERSION}), so nothing in it was checked` };
    }
    if (!doc || typeof doc !== "object" || !doc.packages || !(doc.lockfileVersion >= 2)) {
      return { ok: false, error: `lockfileVersion ${doc && doc.lockfileVersion} has no hasInstallScript flags; regenerate it with npm 7 or later (npm install --package-lock-only)` };
    }
    /** @type {Map<string, {name: string, version: string, resolved: string, integrity: string, runs: boolean}>} */
    const entries = new Map();
    // What comes from npm first: of two entries with one name and version and
    // different bytes, that is the one to check.
    const npm = (/** @type {{resolved: string}} */ e) => (!e.resolved || npmTarball(e.resolved) ? 0 : 1);
    for (const { reason, ...e } of [...lockEntries(doc.packages, packageJson).values()].sort((a, b) => npm(a) - npm(b))) {
      const id = `${e.name}@${e.version}`, had = entries.get(id);
      const why = reason || (had && otherBytes(had.integrity, e.integrity) ? "address" : "");
      if (why) {
        const left = `${why} ${e.name}@${e.resolved || e.version}`;
        leftOut.set(left, { name: e.name, reason: why, runs: e.runs || leftOut.get(left)?.runs === true });
      } else if (had) {
        had.runs ||= e.runs; // one flag is enough
        had.integrity ||= e.integrity;
      } else entries.set(id, e);
    }
    return { ok: true, format: "package-lock.json", entries: [...entries.values()], leftOut: [...leftOut.values()] };
  }
  const lines = t.split(/\r?\n/);
  if (text.includes("# yarn lockfile v1")) {
    /** @type {Array<{name: string, version: string, resolved: string, integrity: string, runs: boolean | undefined}>} */
    const entries = [];
    const seen = new Set();
    let name = "", spec = "", ver = "", resolved = "", integrity = "", byAddress = false;
    const flush = () => {
      const m = /^https:\/\/registry\.(?:yarnpkg\.com|npmjs\.org)\/((?:@[^/]+\/)?[^/]+)\/-\/[^/]+-(\d+\.\d+\.\d+[^/]*)\.tgz$/.exec(resolved.split("#")[0]);
      if (m && m[2] === ver) name = m[1];
      const from = resolved || (spec.includes(":") ? spec : ""); // file: says no more than this
      const reason = notFromNpm(from) || (byAddress && "address") || (ver && !(SEMVER.test(ver) && NPM_NAME.test(name)) ? "name" : "");
      if (reason) leftOut.set(`${name}@${reason === "name" ? ver : from}`, { name, reason });
      else if (ver && !seen.has(`${name}@${ver}`)) {
        seen.add(`${name}@${ver}`);
        entries.push({ name, version: ver, resolved: resolved.split("#")[0].replace(/^https:\/\/registry\.yarnpkg\.com\//, "https://registry.npmjs.org/"), integrity, runs: undefined });
      }
      name = spec = ver = resolved = integrity = "";
      byAddress = false;
    };
    for (const line of lines) {
      if (!line || line.startsWith("#")) continue;
      if (line[0] !== " ") {
        flush();
        const asked = line.replace(/:$/, "").split(",").map((one) => unquote(one.trim()));
        byAddress = asked.some((one) => askedByAddress(cutReference(one)[1]));
        [name, spec] = cutReference(asked[0]);
        if (spec.startsWith("npm:")) {
          const alias = spec.slice(4);
          [name, spec] = cutReference(alias);
          if (!name) [name, spec] = [alias, ""];
        }
        continue;
      }
      const tl = line.trim();
      if (tl.startsWith("version ")) ver = unquote(tl.slice(8));
      else if (tl.startsWith("resolved ")) resolved = unquote(tl.slice(9));
      else if (tl.startsWith("integrity ")) integrity = tl.slice(10).trim();
    }
    flush();
    return { ok: true, format: "yarn.lock", entries, leftOut: [...leftOut.values()] };
  }
  if (text.includes("__metadata:")) {
    /** @type {Array<{name: string, version: string, resolved: string, integrity: string, runs: boolean | undefined}>} */
    const entries = [];
    const seen = new Set();
    for (const line of lines) {
      const tl = line.trim();
      if (!tl.startsWith("resolution:")) continue;
      const res = unquote(tl.slice("resolution:".length));
      // The package a patch: changes has an entry of its own. Where the tarball is
      // not at npm's usual address, "::" and the address follow.
      let [name, ver] = cutReference(res);
      let reason = "";
      if (ver.startsWith("npm:")) {
        ver = ver.slice(4).split("::", 1)[0];
        if (!SEMVER.test(ver) || !NPM_NAME.test(name)) reason = "name";
      } else if (npmTarball(ver)) {
        ({ name, version: ver } = /** @type {{name: string, version: string}} */ (npmTarball(ver)));
      } else {
        reason = leftReason(ver);
        if (!reason) continue;
      }
      if (reason) leftOut.set(`${name}@${ver}`, { name, reason });
      if (reason || seen.has(`${name}@${ver}`)) continue;
      seen.add(`${name}@${ver}`);
      entries.push({ name, version: ver, resolved: "", integrity: "", runs: undefined });
    }
    return { ok: true, format: "yarn.lock", entries, leftOut: [...leftOut.values()] };
  }
  return { ok: false, error: "not a lockfile this reads: package-lock.json (v2 to v4), pnpm-lock.yaml and yarn.lock (v1 and berry) are" };
}

/**
 * Asks the npm registry, from this machine, whether each version runs anything
 * at install: a preinstall, install or postinstall script, or a binding.gyp.
 * Only the npm registry sees these names, as it does when you install.
 * @param {typeof fetch} doFetch
 * @param {Array<{name: string, version: string, runs: boolean | undefined}>} entries
 * @param {string} [registry]
 */
export async function askRegistry(doFetch, entries, registry = "https://registry.npmjs.org") {
  const todo = entries.filter((e) => e.runs === undefined);
  let next = 0;
  const deadline = Date.now() + 60_000;
  const worker = async () => {
    while (next < todo.length && Date.now() < deadline) {
      const e = todo[next++];
      try {
        const res = await doFetch(`${registry}/${e.name.replace("/", "%2F")}/${encodeURIComponent(e.version)}`, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) continue;
        const m = /** @type {any} */ (await res.json());
        if (!m || m.version !== e.version) continue;
        const scripts = m.scripts && typeof m.scripts === "object" ? m.scripts : {};
        e.runs = !!m.gypfile || ["preinstall", "install", "postinstall"].some((s) => typeof scripts[s] === "string" && scripts[s].trim() !== "");
      } catch (err) {
        /* left unknown, and said so */
      }
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
}

/**
 * @param {BridgeConfig} config
 * @param {string} path
 * @param {{fetchImpl?: typeof fetch, registryFetch?: typeof fetch, stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream, sleep?: (ms: number) => Promise<void>}} [io]
 * @param {{failOn?: string[], json?: boolean, waitSeconds?: number, keysUrl?: string}} [opts]
 * @returns {Promise<{code: number}>}
 */
export async function runCheckTree(config, path, io = {}, opts = {}) {
  const doFetch = io.fetchImpl ?? fetch;
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  const sleep = io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const gates = normaliseGates(opts.failOn);
  let file = path;
  if (!file) {
    for (const f of ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"]) {
      try {
        await access(f);
        file = f;
        break;
      } catch (e) {
        /* try the next */
      }
    }
    file = file || "package-lock.json";
  }

  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    err.write(`[kenwea-mcp] could not read ${dataLine(file)}: ${dataLine(/** @type {any} */ (e).message)}\n`);
    return { code: EXIT.USAGE };
  }
  // A yarn.lock does not say which packages are the project's own, and a
  // package-lock.json does not have the overrides; the package.json beside it does.
  let packageJson;
  try {
    packageJson = await readFile(join(dirname(file), "package.json"), "utf8");
  } catch (e) {
    /* without it, a yarn tree is checked package by package, and that is said */
  }
  const parsed = readAnyLockfile(text, packageJson);
  if (!parsed.ok) {
    err.write(`[kenwea-mcp] ${dataLine(file)}: ${dataLine(parsed.error)}\n`);
    return { code: EXIT.USAGE };
  }
  if (parsed.entries.some((e) => e.runs === undefined)) {
    err.write(`[kenwea-mcp] ${dataLine(parsed.format)} does not say which packages run something at install; asking the npm registry\n`);
    await askRegistry(io.registryFetch ?? doFetch, parsed.entries);
  }
  const unknown = parsed.entries.filter((e) => e.runs === undefined);
  const directs = readDirects(text, parsed.format, packageJson);
  const lock = { all: parsed.entries.length, runs: parsed.entries.filter((e) => e.runs === true), unknown: unknown.length, format: parsed.format, directs: directs.length, leftOut: parsed.leftOut };

  const deadline = Date.now() + Math.max(0, opts.waitSeconds ?? 0) * 1000;
  /** @type {any} */
  let tree = null;
  for (;;) {
    tree = lock.runs.length ? await askTree(doFetch, config, lock.runs, directs) : { packages: [] };
    if (!tree.ok && lock.runs.length) {
      err.write(`[kenwea-mcp] ${tree.answered ? "" : "the notary did not answer: "}${dataLine(tree.error)}\n`);
      return { code: EXIT.NO_ANSWER };
    }
    const waiting = (tree.packages || []).filter((/** @type {any} */ p) => p.status === "queued").length;
    if (!waiting || Date.now() + POLL_MS > deadline) break;
    err.write(`[kenwea-mcp] ${waiting} package(s) queued for a check; asking again in ${POLL_MS / 1000} s\n`);
    await sleep(POLL_MS);
  }

  // Verify every answered record here, before anything is said or gated on it.
  // Every entry, not only those that run: a direct dependency checked for its
  // tree is matched against the integrity the lockfile pins for it too.
  const byId = new Map(parsed.entries.map((r) => [`${r.name}@${r.version}`, r]));
  /** @type {Array<{name: string, version: string, status: string, facts?: any, item?: any, error?: string, refusals?: string[], coveredBy?: string}>} */
  const rows = [];
  for (const item of tree.packages || []) {
    const row = { name: String(item.name), version: String(item.version), status: String(item.status), item };
    if (item.status === "answered") {
      const checked = await verifyRecord(doFetch, item, String(item.artifactRef), opts.keysUrl ?? KEYS_URL);
      const lockEntry = byId.get(`${row.name}@${row.version}`);
      if (!checked.ok) {
        rows.push({ ...row, status: "unverified", error: checked.error });
        continue;
      }
      if (lockEntry && lockEntry.integrity) {
        const match = await matchTarball(doFetch, { tarball: String(item.artifactRef), integrity: lockEntry.integrity, shasum: "" }, String(checked.facts.contentSha256 ?? ""));
        if (!match.ok && match.unreachable) {
          // Not read here, so not compared: no answer, not a bad record (0.8.3).
          rows.push({ ...row, status: "unreachable", error: `the tarball could not be read here: ${match.error}` });
          continue;
        }
        if (!match.ok) {
          rows.push({ ...row, status: "unverified", error: `not about the bytes your lockfile installs: ${match.error}` });
          continue;
        }
      }
      rows.push({ ...row, facts: checked.facts, refusals: gateRefusals(gates, checked.facts) });
    } else if (item.status === "covered") {
      rows.push({ ...row, coveredBy: String(item.coveredBy || "") });
    } else {
      rows.push(row);
    }
  }

  // A package that was sent and has no row is one the answer passed over.
  const said = new Set(rows.map((r) => `${r.name}@${r.version}`));
  for (const r of lock.runs) if (!said.has(`${r.name}@${r.version}`)) rows.push({ name: r.name, version: r.version, status: "no_answer" });
  // A covered package is answered by the record of the direct dependency that
  // covers it, which is a row of its own and is gated as one. Without that row
  // nothing answers for it.
  const own = new Set(rows.filter((r) => r.status !== "covered").map((r) => `${r.name}@${r.version}`));
  for (const r of rows) if (r.status === "covered" && !own.has(r.coveredBy || "")) Object.assign(r, { status: "no_answer", error: `${r.coveredBy || "the package"} is said to cover it and is not in the answer` });
  // Another version of the same package is covered only when the signed record of
  // the one that covers it says that it ran there (0.8.6).
  for (const r of rows) {
    const by = r.status === "covered" && rows.find((o) => o.name === r.name && o.version !== r.version && `${o.name}@${o.version}` === r.coveredBy);
    if (!by || !by.facts) continue;
    const ran = by.facts.dependencies && by.facts.dependencies.installSteps;
    if (!Array.isArray(ran) || !ran.some((s) => String(s).startsWith(`${r.name}@${r.version} `))) Object.assign(r, { status: "no_answer", error: `the record of ${r.coveredBy} does not say that it ran there` });
  }

  if (opts.json) {
    out.write(JSON.stringify({ lockfile: file, format: lock.format, packages: lock.all, runSomething: lock.runs.length, unknown: lock.unknown, leftOut: lock.leftOut, checkedThrough: tree.checkedThrough || "each_package", results: rows.map(({ item, ...r }) => r) }) + "\n");
  } else {
    out.write(render(file, lock, rows));
  }

  const unverified = rows.filter((r) => r.status === "unverified");
  for (const r of unverified) err.write(`[kenwea-mcp] ${dataLine(r.name)}@${dataLine(r.version)}: the record did not verify: ${dataLine(r.error)}\n`);
  if (unverified.length) return { code: EXIT.UNVERIFIED };
  if (!gates.length) return { code: EXIT.OK };
  if (lock.unknown) err.write(`[kenwea-mcp] gate: ${lock.unknown} package(s) could not be classified, so --fail-on ${gates.join(",")} cannot pass\n`);
  const which = `--fail-on ${gates.join(",")}`;
  // What was left out has no record: a gate says so, and does not pass where the
  // lockfile says it runs something, or where it is an npm package.
  const holds = (/** @type {LeftOut} */ l) => l.runs || l.reason === "name";
  const open = lock.leftOut.filter(holds);
  if (open.length) err.write(`[kenwea-mcp] gate: ${open.length} of the entries left out run something at install, or have a name this does not read (${names(open)}), so ${which} cannot pass\n`);
  if (lock.leftOut.length > open.length) err.write(`[kenwea-mcp] gate: ${lock.leftOut.length - open.length} left out and not checked (${leftOutWords(lock.leftOut.filter((l) => !holds(l)))}), so ${which} does not cover them\n`);
  const pending = rows.filter((r) => r.status !== "answered" && r.status !== "covered");
  // The verdict gates read a verdict, and a check that did not finish may have a
  // passing one; the other gates refuse it themselves (gateRefusals).
  for (const r of rows) if (r.facts && !(r.refusals || []).length && unfinished(r.facts)) err.write(`[kenwea-mcp] gate: ${dataLine(r.name)}@${dataLine(r.version)}: the check did not finish (${dataLine(r.facts.reasonCode)}), which is not a pass; ${which} lets it through\n`);
  for (const r of pending) err.write(`[kenwea-mcp] gate: ${dataLine(r.name)}@${dataLine(r.version)} ${noRecord(r)}, so ${which} cannot pass; ${whatToDo(r)}\n`);
  const refused = rows.filter((r) => r.refusals && r.refusals.length);
  for (const r of refused) for (const why of r.refusals || []) err.write(`[kenwea-mcp] gate: ${dataLine(r.name)}@${dataLine(r.version)}: ${why}\n`);
  if (refused.length) return { code: EXIT.GATE };
  if (pending.length || open.length || lock.unknown) return { code: EXIT.NO_ANSWER };
  return { code: EXIT.OK };
}

/**
 * @param {typeof fetch} doFetch
 * @param {BridgeConfig} config
 * @param {Array<{name: string, version: string}>} runs
 * @param {Array<{name: string, version: string}>} [directs]
 */
async function askTree(doFetch, config, runs, directs = []) {
  const active = { ...config, url: notaryUrl(config.url) };
  const session = { sessionId: null };
  const res = await rpc(doFetch, active, session, {
    jsonrpc: "2.0",
    id: "check-tree",
    method: "tools/call",
    params: {
      name: "kenwea_notary_check_tree",
      arguments: {
        packages: runs.map((r) => ({ name: r.name, version: r.version, hasInstallScript: true })),
        ...(directs.length ? { directs: directs.map((d) => ({ name: d.name, version: d.version })) } : {}),
      },
    },
  }, 60_000);
  if (!res.ok) return { ok: false, error: res.error || `HTTP ${res.status}` };
  const result = extractToolResult(res.body);
  if (res.body && res.body.result && res.body.result.isError) {
    // This is its answer: a sentence of its own on why there is no tree.
    return { ok: false, answered: true, error: `${(result && result.error) || "refused"}${result && result.detail ? `: ${result.detail}` : ""}` };
  }
  if (!result || typeof result !== "object") return { ok: false, error: "no readable result" };
  return { ok: true, ...result };
}

/** Why a row has no record to gate on. @param {{status: string, error?: string}} r */
function noRecord(r) {
  switch (r.status) {
    case "queued": return "has no record yet (queued)";
    case "not_queued": return "has no record and is not queued for a check";
    case "not_checkable": return "is not a package and version of the npm registry";
    case "no_answer": return r.error ? `has no answer (${dataLine(r.error)})` : "is not in the notary's answer";
    case "unreachable": return `has a record that was not compared with your lockfile (${dataLine(r.error)})`;
  }
  return `has no record (${dataLine(r.status)})`;
}

/**
 * What the person who runs the build can do about it. Waiting helps only a
 * package that is queued.
 * @param {{name: string, version: string, status: string, error?: string, coveredBy?: string}} r
 */
function whatToDo(r) {
  // The name comes from the lockfile or the answer, and this is a line to copy.
  const alone = NPM_NAME.test(r.name) && SEMVER.test(r.version) ? `check it on its own (npx -y @kenwea/mcp check ${r.name}@${r.version})` : "check it on its own";
  switch (r.status) {
    case "queued": return "try --wait 600, or run this again later";
    case "not_queued": return `${alone}, then run this again`;
    case "not_checkable": return "waiting does not change that, so read what it runs at install yourself";
    // The notary answers from the record it keeps, so asking again changes nothing.
    case "no_answer": if (r.error && r.error.startsWith("the record of ")) return `this stays so until the notary has a newer record of ${r.coveredBy}, so ${alone} and decide from that`;
      return `run this again, and if it stays so ${alone}`;
    case "unreachable": return "run this again where that address can be read";
  }
  return `run this again, or ${alone}`;
}

/** The names of what was left out, for the person at this terminal. @param {LeftOut[]} left */
function names(left) {
  const known = left.filter((l) => l.name);
  const shown = known.slice(0, 10).map((l) => dataLine(l.name));
  if (left.length > shown.length) shown.push(`${shown.length ? "and " : ""}${left.length - shown.length} more`);
  return shown.join(", ");
}

/** @param {string} file @param {{all: number, runs: any[], unknown?: number, format?: string, directs?: number, leftOut: LeftOut[]}} lock @param {any[]} rows */
function render(file, lock, rows) {
  const answered = rows.filter((r) => r.facts);
  const queued = rows.filter((r) => !["answered", "covered", "unverified", "unreachable"].includes(r.status));
  const covered = rows.filter((r) => r.status === "covered");
  const lines = [`Kenwea notary: ${dataLine(file)}`, ""];
  const said = lock.format === "package-lock.json" ? "your lockfile says so" : "your lockfile or, where it does not say, the npm registry, asked from here";
  lines.push(`  ${lock.all} packages; ${lock.all - lock.runs.length - (lock.unknown || 0)} run nothing of their own at install (${said}; their names did not go to Kenwea, except your direct dependencies').`);
  if (lock.unknown) lines.push(`  ${lock.unknown} could not be asked of the registry in time and are not checked.`);
  if (lock.leftOut.length) lines.push(`  ${lock.leftOut.length} more left out and not checked: ${leftOutWords(lock.leftOut)} (${names(lock.leftOut)}).`);
  lines.push(`  ${lock.runs.length} run something. ${answered.length} record(s) verified, ${queued.length} not checked yet.`);
  if (lock.directs) lines.push("  Checked through your direct dependencies, each with its whole tree, so a step runs under the package that pulled it in.");
  else lines.push("  The lockfile does not say which packages are your own, so each was checked on its own; a step that acts only under its parent can look quiet.");
  lines.push("");
  const order = { sends_credentials: 0, reads_credentials: 1, network: 2, unfinished: 3, quiet: 4, nothing_runs: 5 };
  answered.sort((a, b) => ((/** @type {any} */ (order))[a.facts.level] ?? 3) - ((/** @type {any} */ (order))[b.facts.level] ?? 3));
  for (const r of answered) {
    const level = dataLine(r.facts.level || r.facts.verdict || "").toUpperCase();
    // The gates on network and credentials read only what a load did, so one
    // that did not run or finish is said here (0.8.5).
    const state = loadState(r.facts);
    lines.push(`  ${level.padEnd(18)} ${dataLine(r.name)}@${dataLine(r.version)}${state === "ran" || !state ? "" : ` (on load: ${state})`}`);
    if (r.item && r.item.summary && r.facts.level !== "quiet") lines.push(`  ${" ".repeat(18)} ${UNSIGNED} ${dataLine(r.item.summary, 300)}`);
  }
  for (const r of covered) lines.push(`  ${"UNDER".padEnd(18)} ${dataLine(r.name)}@${dataLine(r.version)}, run inside ${dataLine(r.item && r.item.coveredBy)}`);
  for (const r of queued) lines.push(`  ${(r.status === "queued" ? "QUEUED" : "NO RECORD").padEnd(18)} ${dataLine(r.name)}@${dataLine(r.version)}`);
  for (const r of rows.filter((x) => x.status === "unverified")) lines.push(`  ${"NOT VERIFIED".padEnd(18)} ${dataLine(r.name)}@${dataLine(r.version)}`);
  for (const r of rows.filter((x) => x.status === "unreachable")) lines.push(`  ${"NOT READ".padEnd(18)} ${dataLine(r.name)}@${dataLine(r.version)}: ${dataLine(r.error)}`);
  if (queued.some((r) => r.status === "queued")) lines.push("", "  Queued packages are checked in the background, about two a minute. Run again later, or add --wait 600.");
  lines.push("", "  Each record is signed and was verified here against the published keys:", `  ${KEYS_URL}`, "");
  return lines.join("\n");
}
