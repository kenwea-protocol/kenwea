// Package names that Kenwea resolves: pypi:, clawhub: and npm ranges (0.8.4).
//
// An npm name with a version or a tag is resolved on this machine (check.js), so
// the record can be tied to the tarball npm installs. These forms are sent to the
// notary by name, because picking the wheel or the version takes its rules. What
// it answers is therefore a claim, and it is checked here against the registry
// itself: that the project and the version are the ones asked for, that the
// registry lists the very file the signed record is about, and that the sha256
// the registry publishes for it is the signed one. What was not checked is said
// in the same sentence.

import { allows, sameVersion } from "./pep440.js";

const TIMEOUT_MS = 30_000;

/**
 * @typedef {{kind: "npm"|"range"|"pypi"|"clawhub", name: string, version: string, spec: string}} Spec
 * version is an exact version, a tag (npm), a range or a specifier, or "".
 */
/** @typedef {{ok: true, said: string} | {ok: false, error: string, unreachable?: boolean}} FileCheck */

const EXACT_NPM = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
// What npm reads as a range and not as a tag: operators, or a partial version.
const NPM_RANGE = /[\^~<>=*|\s]|^v?\d+(\.(\d+|[xX])){0,2}$|^[xX]$/;

/**
 * @param {string} input
 * @returns {Spec | {error: string}}
 */
export function parseSpec(input) {
  const s = input.trim();
  const prefix = /^([a-z][a-z0-9+.-]*):/i.exec(s);
  if (!prefix) {
    // The scope's own leading "@" is not the version separator; look past it.
    const sep = s.indexOf("@", 1);
    const name = sep === -1 ? s : s.slice(0, sep);
    const version = sep === -1 ? "" : s.slice(sep + 1).trim();
    return { kind: !EXACT_NPM.test(version) && NPM_RANGE.test(version) ? "range" : "npm", name, version, spec: s };
  }
  const rest = s.slice(prefix[0].length).trim();
  if (prefix[1] === "pypi") {
    if (rest.includes(";")) return { error: `"${s}" carries an environment marker (after the ;), which the notary does not read; give a name with a version or a specifier, such as pypi:requests>=2.31` };
    if (rest.includes("[")) return { error: `"${s}" asks for extras, which the notary does not install, so the record would leave out what they add; check the name without them, and each package they add by its own name` };
    const m = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:@\s*([A-Za-z0-9.!+_-]+)|((?:[~=!<>]=|===|<|>)[A-Za-z0-9.!+_*,~=<>\s-]+))?$/.exec(rest);
    if (!m) return { error: `"${s}" is not a PyPI name with an optional version or specifier (pypi:requests, pypi:requests@2.31.0, pypi:requests>=2.31,<3)` };
    const pin = /^===?\s*([A-Za-z0-9.!+_-]+)$/.exec(m[3] ?? "");
    return { kind: "pypi", name: m[1], version: m[2] ?? (pin ? pin[1] : (m[3] ?? "").trim()), spec: s };
  }
  if (prefix[1] === "clawhub") {
    const m = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@([0-9A-Za-z][0-9A-Za-z.+-]*))?$/i.exec(rest);
    if (!m) return { error: `"${s}" is not a ClawHub plugin name with an optional version (clawhub:name, clawhub:@owner/name@1.2.0)` };
    return { kind: "clawhub", name: m[1].toLowerCase(), version: m[2] ?? "", spec: s };
  }
  return { error: `${prefix[0]} is not a prefix this command reads; use pypi: for PyPI, clawhub: for an OpenClaw plugin on ClawHub, and no prefix for npm` };
}

/** @param {typeof fetch} doFetch @param {string} url @returns {Promise<{status: number, body: any, error: string}>} status 0: no readable answer */
async function getJson(doFetch, url) {
  try {
    const res = await doFetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return { status: res.status, body: null, error: `HTTP ${res.status}` };
    return { status: res.status, body: JSON.parse(await res.text()), error: "" };
  } catch (e) {
    return { status: 0, body: null, error: String((e && /** @type {any} */ (e).message) || e) };
  }
}

const pyName = (/** @type {string} */ n) => n.toLowerCase().replace(/[-_.]+/g, "-");
const pypiUrl = (/** @type {string} */ name, version = "") => `https://pypi.org/pypi/${pyName(name)}/${version ? `${encodeURIComponent(version)}/` : ""}json`;
const clawhubUrl = (/** @type {string} */ name) => `https://clawhub.ai/api/v1/packages/${name.replace("/", "%2F")}/versions`;

/**
 * A name without a version is the registry's current one, read here as for npm,
 * so Kenwea cannot answer about an older release.
 * @param {typeof fetch} doFetch @param {Spec} t
 * @returns {Promise<{ok: true, spec: Spec} | {ok: false, error: string}>}
 */
export async function pinCurrent(doFetch, t) {
  if (t.version || (t.kind !== "pypi" && t.kind !== "clawhub")) return { ok: true, spec: t };
  const py = t.kind === "pypi";
  const site = py ? "PyPI" : "ClawHub";
  const res = await getJson(doFetch, py ? pypiUrl(t.name) : clawhubUrl(t.name));
  if (res.status === 404) return { ok: false, error: `${site} does not list ${t.name}` };
  if (!res.body) return { ok: false, error: `${site} did not answer for ${t.name}: ${res.error}` };
  const version = py
    ? res.body.info?.version
    : (Array.isArray(res.body.items) ? res.body.items : []).find((/** @type {any} */ i) => Array.isArray(i?.distTags) && i.distTags.includes("latest"))?.version;
  if (typeof version !== "string" || !version) return { ok: false, error: `${site} names no current version of ${t.name}; name one, as ${t.kind}:${t.name}@1.0.0` };
  return { ok: true, spec: { ...t, version, spec: `${t.kind}:${t.name}@${version}` } };
}

/**
 * Whether what Kenwea says it resolved is what was asked for.
 * @param {Spec} t @param {unknown} resolved "name@version", with the prefix for PyPI and ClawHub
 * @returns {{ok: true, name: string, version: string, chosen: string} | {ok: false, error: string, unreachable?: boolean}} chosen: the sentence for a choice only Kenwea made, or ""
 */
export function readResolved(t, resolved) {
  if (typeof resolved !== "string") return { ok: false, unreachable: true, error: "the answer does not say which version it is about" };
  const bare = t.kind === "range" ? resolved : resolved.startsWith(`${t.kind}:`) ? resolved.slice(t.kind.length + 1) : "";
  const at = bare.lastIndexOf("@");
  const name = bare.slice(0, Math.max(at, 0));
  const version = bare.slice(at + 1);
  const same = t.kind === "pypi" ? pyName(name) === pyName(t.name) : name === t.name;
  if (!same || !version) return { ok: false, error: `the answer is about ${resolved}, not ${t.name}` };
  if (t.kind === "range" && !EXACT_NPM.test(version)) return { ok: false, error: `the answer names ${resolved}, which is not one version` };
  const open = t.kind === "range" || (t.kind === "pypi" && /[~=!<>*]/.test(t.version));
  if (!open && (t.kind === "pypi" ? !sameVersion(version, t.version) : version !== t.version)) {
    return { ok: false, error: `the answer is about version ${version}, not ${t.version}` };
  }
  if (!open) return { ok: true, name, version, chosen: "" };
  // A specifier is read here (0.8.5). An npm range is not: its rules are npm's.
  const fits = t.kind === "pypi" ? allows(version, t.version) : null;
  if (fits === false) return { ok: false, error: `the answer is about version ${version}, which ${t.version} does not allow` };
  const said = fits ? "it fits, and whether a newer one does too was not checked here" : "whether it fits was not checked here";
  return { ok: true, name, version, chosen: `. Kenwea chose ${version} for ${t.version}; ${said}` };
}

/**
 * Whether PyPI or ClawHub itself lists the file the signed record is about, with
 * the signed sha256.
 * @param {typeof fetch} doFetch @param {Spec} t
 * @param {{name: string, version: string, chosen: string}} got from readResolved
 * @param {any} facts the verified signed facts
 * @returns {Promise<FileCheck>}
 */
export async function matchRegistryFile(doFetch, t, got, facts) {
  const py = t.kind === "pypi";
  const site = py ? "PyPI" : "ClawHub";
  const label = `${got.name} ${got.version}`;
  const ref = String(facts.artifactRef);
  const res = await getJson(doFetch, py ? pypiUrl(got.name, got.version) : `${clawhubUrl(got.name)}/${encodeURIComponent(got.version)}/artifact`);
  if (res.status === 404) return { ok: false, error: `${site} does not list ${label}` };
  if (!res.body) return { ok: false, unreachable: true, error: `${site} did not answer for ${label}: ${res.error}` };
  // A ClawHub reference carries the release and its hash after the "#", which is
  // never sent to ClawHub; the address before it is the download.
  const artifact = res.body.artifact;
  const file = py
    ? (Array.isArray(res.body.urls) ? res.body.urls : []).find((/** @type {any} */ u) => u && u.packagetype === "bdist_wheel" && u.url === ref)
    : artifact && typeof artifact.downloadUrl === "string" && [artifact.downloadUrl, artifact.legacyDownloadUrl].includes(ref.split("#")[0]) ? artifact : null;
  if (!file) return { ok: false, error: `${site} does not list ${ref} for ${label}` };
  const sha256 = py ? file.digests?.sha256 : file.sha256;
  if (typeof sha256 !== "string" || !sha256) return { ok: false, unreachable: true, error: `${site} publishes no sha256 for ${label}, so the record cannot be compared with it here` };
  if (sha256.toLowerCase() !== facts.contentSha256) return { ok: false, error: `${site} publishes sha256 ${sha256} for ${label}, the record ${facts.contentSha256 || "none"}` };
  const other = py && !ref.endsWith("-none-any.whl") ? ". pip may pick another file of this release on your system" : "";
  return { ok: true, said: `${site} ${py ? "lists this file" : "publishes this download"} for ${label} with the sha256 in the signed record; the file itself was not downloaded here${got.chosen}${other}` };
}
