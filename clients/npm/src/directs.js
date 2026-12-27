// The project's own dependencies, read from what is on this machine (0.7.0).
//
// A step runs inside the project, under the package that pulled it in:
// @scarf/scarf reports install telemetry only for the package that depends on
// it, and alone it sends nothing. So the notary checks a tree through its direct
// dependencies, each with its whole tree, and the packages under one are
// answered by its record. This reads which those are: the root of a
// package-lock.json, every importer of a pnpm-lock.yaml (each workspace package
// is a project of its own; 0.7.1) or the top level of a v5 or v6 one (pnpmlock.js),
// and for a yarn.lock, which does not say, the package.json beside it matched
// against the lockfile's entries. Their names and versions go to the notary
// with the packages that run something.

import { NPM_NAME, SEMVER, lockEntries, npmTarball } from "./leftout.js";
import { pnpmDocuments } from "./pnpmlock.js";

/** @param {string} s */
function unquote(s) {
  s = s.trim();
  return s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0] ? s.slice(1, -1) : s;
}

/** @param {Array<{name: string, version: string}>} list */
function unique(list) {
  const seen = new Set();
  const out = [];
  for (const d of list) {
    const id = `${d.name}@${d.version}`;
    // A git or a private reference is no version of npm, and its address may hold a
    // token: it is not sent.
    if (NPM_NAME.test(d.name) && SEMVER.test(d.version) && !seen.has(id)) {
      seen.add(id);
      out.push(d);
    }
  }
  return out.sort((a, b) => (`${a.name}@${a.version}` < `${b.name}@${b.version}` ? -1 : 1));
}

/**
 * @param {string} text the lockfile
 * @param {string} format as readAnyLockfile said
 * @param {string} [packageJson] the package.json beside it, for a yarn.lock
 * @returns {Array<{name: string, version: string}>} empty when it cannot be said
 */
export function readDirects(text, format, packageJson) {
  if (format === "package-lock.json") return packageLockDirects(text, packageJson);
  if (format === "pnpm-lock.yaml") {
    const read = pnpmDocuments(text);
    return read.ok ? unique(read.docs.flatMap((d) => d.directs)) : [];
  }
  if (format === "yarn.lock" && packageJson) return yarnDirects(text, packageJson);
  return [];
}

/** @param {string} text @param {string} [packageJson] */
function packageLockDirects(text, packageJson) {
  /** @type {any} */
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    return [];
  }
  const pkgs = doc && doc.packages;
  const root = pkgs && pkgs[""];
  if (!root) return [];
  const entries = lockEntries(pkgs, packageJson);
  /** @type {Array<{name: string, version: string}>} */
  const out = [];
  for (const group of [root.dependencies, root.devDependencies, root.optionalDependencies]) {
    for (const name of Object.keys(group || {})) {
      const p = entries.get(`node_modules/${name}`);
      if (p && !p.reason) out.push({ name: p.name, version: p.version });
    }
  }
  return unique(out);
}

/**
 * A yarn.lock keys each entry by the specs that resolved to it ("express@^4.21.0"
 * in v1, "express@npm:^4.21.0" in berry); the package.json says which specs are
 * the project's own.
 * @param {string} text @param {string} packageJson
 */
function yarnDirects(text, packageJson) {
  /** @type {any} */
  let pj;
  try {
    pj = JSON.parse(packageJson);
  } catch (e) {
    return [];
  }
  /** @type {Map<string, string>} spec -> version */
  const specs = new Map();
  /** @type {string[]} */
  let keys = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    if (line[0] !== " ") {
      keys = line.replace(/:\s*$/, "").split(",").map((k) => unquote(k)).filter(Boolean);
      continue;
    }
    const t = line.trim();
    const m = /^version:?\s+"?([^"\s]+)"?$/.exec(t);
    if (m) for (const k of keys) specs.set(k, m[1]);
  }
  /** @type {Array<{name: string, version: string}>} */
  const out = [];
  for (const group of [pj.dependencies, pj.devDependencies, pj.optionalDependencies]) {
    for (const [name, range] of Object.entries(group || {})) {
      const v = specs.get(`${name}@${range}`) || specs.get(`${name}@npm:${range}`);
      // An address, a folder or a git repository is not the npm package of that name.
      const npm = npmTarball(String(range));
      if (v && (npm || /^(npm|patch):|^[^:/]*$/.test(String(range)))) out.push(npm || { name, version: v });
    }
  }
  return unique(out);
}
