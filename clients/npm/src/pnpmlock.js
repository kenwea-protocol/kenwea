// The documents of a pnpm-lock.yaml.
//
// Since pnpm 11 the file may hold two: first what pnpm itself needs (the pinned
// pnpm and the config dependencies), then the project's own. Since 12.19
// (2026-11-10) the project's may be in lockfileVersion 13.0, which pnpm 12 writes
// when lockfile.format is v13 and pnpm 13 writes by default. That one is JSON
// with a comma after every last entry, has one packages section and no
// snapshots, and leaves out a dependency's version when it follows from the
// specifier.
//
// Every document is read, or the file is refused. The server reads the same way
// (apps/api/internal/platform/sandbox/pnpmlock.go): change both.

import { NPM_NAME, SEMVER, cutReference, leftReason, npmTarball } from "./leftout.js";

const MAX_LINE = 1 << 20; // as the server
const MAX_NESTED = 64; // the format itself needs about 8

/**
 * @typedef {{name: string, version: string, resolved: string, integrity: string, runs: boolean | undefined}} LockEntry
 * @typedef {{name: string, version: string}} Direct
 * @typedef {{yaml: string, directs: Direct[]} | {entries: LockEntry[], directs: Direct[], leftOut: Map<string, import("./leftout.js").LeftOut>}} PnpmDocument
 */

const GROUPS = ["dependencies", "devDependencies", "optionalDependencies"];

/** A lockfile that is refused, with the sentence that says why. */
class Refused extends Error {}

/** @param {string} what */
const bad = (what) => new Refused(`this pnpm-lock.yaml could not be read (${what}), so nothing in it was checked`);

/** @param {string} version */
const badVersion = (version) =>
  new Refused(`this pnpm-lock.yaml has a part with lockfileVersion ${quoted(version, 20)} in a form this does not read, so nothing in it was checked; this reads 5, 6 and 9, and 13.0 as pnpm 12.19 and later write it`);

/** @param {string} s @param {number} [max] */
const quoted = (s, max = 80) => JSON.stringify(s.slice(0, max));

/**
 * Whether a file is a pnpm-lock.yaml; a package-lock.json has a number for its
 * lockfileVersion.
 * @param {string} trimmed the file without its byte order mark and first "---"
 */
export function isPnpmLock(trimmed) {
  return trimmed.startsWith("lockfileVersion:") || /^\{\s*"lockfileVersion"\s*:\s*"\d+\.\d/.test(trimmed);
}

/**
 * Every document of a pnpm-lock.yaml: one in block YAML as its text, for the line
 * readers, and one in lockfileVersion 13.0 already read.
 * @param {string} text
 * @returns {{ok: true, docs: PnpmDocument[]} | {ok: false, error: string}}
 */
export function pnpmDocuments(text) {
  const docs = text.replace(/^\uFEFF/, "").split(/(?:^|\n)---[ \t\r]*(?=\n|$)/).map((d) => d.trim()).filter(Boolean);
  try {
    if (!docs.length || docs.length > 2) {
      throw new Refused(`this pnpm-lock.yaml holds ${docs.length} documents and pnpm writes one or two, so nothing in it was checked`);
    }
    return { ok: true, docs: docs.map((doc) => (doc[0] === "{" ? readPnpmJson(doc) : yamlDocument(doc))) };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, error: e.message };
    throw e;
  }
}

/**
 * Refuses a document the line readers would read in part, and reads the project's
 * own dependencies. pnpm writes these files itself, always in one layout, so
 * whatever is not in that layout refuses the file, even where YAML would allow it
 * (0.8.6). Inside packages, snapshots and the projects' dependencies each line must
 * be one that is known at its depth, with a name and version that can be told.
 * Sections that name no package are not read.
 * @param {string} doc
 */
function yamlDocument(doc) {
  if (!doc.startsWith("lockfileVersion:")) throw badVersion("");
  /** @type {Direct[]} */
  const directs = [];
  let version = "", section = "", group = "", dependency = "";
  let asked = false; // the line before was "? " and a name
  let parent = 0; // the depth of the last known line
  const seen = new Set();
  const other = () => new Refused(`the ${section} section of this pnpm-lock.yaml is not written the way pnpm writes it, so nothing in it was checked`);
  const known = (/** @type {string} */ key) => {
    const p = pnpmKey(version, key);
    if (!p) throw bad(`it is not clear which package ${quoted(key)} is`);
    return p;
  };
  const direct = (/** @type {string} */ name, /** @type {string} */ value) => {
    value = unquote(value);
    // "1.2.3(peer@1)" or v5's "1.2.3_peer@1"; an alias has the key of the package it
    // leads to, which is not under its own name in the list.
    const bare = value.split(/[(_]/, 1)[0];
    const p = SEMVER.test(bare) ? { name, version: bare, reason: "" } : known(value);
    if (!p.reason && NPM_NAME.test(p.name)) directs.push({ name: p.name, version: p.version });
  };
  for (const line of doc.split("\n")) {
    if (line.length >= MAX_LINE - 1) throw new Refused("a line of the lockfile is longer than this reads, so nothing in it was checked");
    let text = line.trimEnd();
    if (!text || /^ *#/.test(text)) continue;
    if (text.includes("\r")) throw new Refused("this pnpm-lock.yaml has a line break pnpm does not write, so nothing in it was checked"); // one of its own in YAML
    if (text[0] !== " ") {
      const top = /^([A-Za-z]+):(.*)$/.exec(text);
      if (!top || asked) throw new Refused("this pnpm-lock.yaml has a part that is not written the way pnpm writes it, so nothing in it was checked");
      const value = top[2].trim();
      section = top[1];
      group = GROUPS.includes(section) ? section : "";
      dependency = "";
      parent = 0;
      if (seen.has(section) || ((group || ["packages", "snapshots", "importers"].includes(section)) && value && value !== "{}")) throw other();
      seen.add(section);
      if (section === "lockfileVersion") {
        version = unquote(value);
        if (!/^(5|6|9)(\.\d+)?(-inlineSpecifiers)?$/.test(version)) throw badVersion(version);
      }
      continue;
    }
    const listed = section === "packages" || section === "snapshots";
    if (!listed && section !== "importers" && !group) continue;
    if (listed) {
      if (asked !== /^  :( |$)/.test(text)) throw other();
      asked = text.startsWith("  ? ");
      text = pnpmLine(text);
      if (!text) {
        parent = 2;
        continue;
      }
    }
    const entry = text.replace(/^ +/, "");
    const depth = text.length - entry.length;
    if ((depth > parent + 2 && !(listed && parent === 4)) || (depth % 2 && !(listed && depth > 4))) throw other();
    if (listed && depth > 4) continue; // inside a field
    const inProject = section === "importers" ? depth - 4 : depth;
    if (section === "importers" && depth > 4 && !group) { // another field of a project
      parent = depth;
      continue;
    }
    const kv = cutPnpmKey(entry);
    if (!kv) throw other();
    const [key, value] = kv;
    const bare = !value || value === "{}", word = /^[A-Za-z]+$/.test(key);
    if (listed && depth === 2) {
      if (!bare) throw other();
      known(key);
    } else if (listed) {
      if (!word || (key === "requiresBuild" && value !== "true" && value !== "false")) throw other();
    } else if (inProject <= 0) {
      group = depth === 4 && GROUPS.includes(key) ? key : "";
      if (depth === 4 ? !word || (group && !bare) : !bare) throw other();
    } else if (inProject === 2) {
      dependency = value ? "" : key;
      if (value) direct(key, value); // v5
    } else if (inProject === 4 && (key === "specifier" || key === "version") && value) {
      if (key === "version" && dependency) direct(dependency, value);
    } else {
      throw other();
    }
    parent = depth;
  }
  if (asked) throw other();
  return { yaml: doc, directs };
}

/** @param {string} s */
function unquote(s) {
  s = s.trim();
  return s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0] ? s.slice(1, -1) : s;
}

/**
 * A line of a packages section in its usual form. A name of more than 1,024
 * characters stands after "? ", and its first field after ": " on the next line.
 * @param {string} line
 */
export function pnpmLine(line) {
  if (line.startsWith("  ? ")) return `  ${line.slice(4)}:`;
  if (/^  : *$/.test(line)) return "";
  return line.startsWith("  : ") ? `    ${line.slice(4)}` : line;
}

/**
 * "key: value", or null for a key with an escape in it or one that is not written
 * on its own.
 * @param {string} entry
 * @returns {[string, string] | null}
 */
export function cutPnpmKey(entry) {
  const q = /^(?:'((?:[^']|'')+)'|"([^"\\]+)"):(?: (.*))?$/.exec(entry);
  if (q) return [q[1]?.replaceAll("''", "'") ?? q[2], (q[3] ?? "").trim()];
  if (/^['"?:{}[\],&*!|>%@`#-]/.test(entry)) return null;
  let at = entry.indexOf(": ");
  if (at < 0 && entry.endsWith(":")) at = entry.length - 1;
  const key = entry.slice(0, Math.max(at, 0));
  return key && key === key.trim() && !key.includes(" #") ? [key, entry.slice(at + 1).trim()] : null;
}

/**
 * The key of a package, in the form of the lockfileVersion: v5 "/name/1.2.3_peer",
 * v6 "/name@1.2.3(peer@1)", v9 "name@1.2.3". reason says why a known kind of entry
 * is left out, and version is then the reference. A folder of the project has no
 * name and no reason. Null when it is none of these.
 * @param {string} lock @param {string} key
 * @returns {{name: string, version: string, reason: string} | null}
 */
export function pnpmKey(lock, key) {
  const paren = key.indexOf("(");
  if (paren > 0) key = key.slice(0, paren);
  let name = "", version = "";
  const nine = lock.startsWith("9");
  const npm = nine && npmTarball(key);
  if (npm) return { ...npm, reason: "" };
  if (nine) {
    [name, version] = cutReference(key);
    if (name.includes(":")) [name, version] = ["", key]; // link:../@scope/folder
  } else if (key[0] !== "/") {
    version = key; // starts with a host or a scheme
  } else {
    const five = lock.startsWith("5");
    const at = key.lastIndexOf(five ? "/" : "@");
    if (at > 1) [name, version] = [key.slice(1, at), key.slice(at + 1)];
    if (five) version = version.split("_", 1)[0];
  }
  if (name && SEMVER.test(version)) return /[ \\:]/.test(name) ? null : { name, version, reason: NPM_NAME.test(name) ? "" : "name" };
  if (version.includes(":") || (!nine && !name && version.includes("/"))) {
    const reason = leftReason(version);
    if (!reason) return { name: "", version: "", reason };
    return reason === "file" || !version.includes(" ") ? { name, version, reason } : null;
  }
  return null;
}

/** @param {any} v */
const isMap = (v) => !!v && typeof v === "object" && !Array.isArray(v);
/** An object's own field, so that a name like "constructor" finds nothing. @param {any} o @param {string} k */
const own = (o, k) => (isMap(o) && Object.hasOwn(o, k) ? o[k] : undefined);
/** @param {any} v */
const str = (v) => (typeof v === "string" ? v : "");

/**
 * A lockfileVersion 13.0 document.
 * @param {string} text
 */
function readPnpmJson(text) {
  const clean = strictJson(text);
  /** @type {any} */
  let doc;
  try {
    doc = JSON.parse(clean);
  } catch (e) {
    throw bad("its second format is not valid JSON");
  }
  const version = str(own(doc, "lockfileVersion"));
  if (version !== "13.0") throw badVersion(version);
  const projects = own(doc, "projects"), packages = own(doc, "packages") ?? {}, settings = own(doc, "settings") ?? {};
  const catalogs = own(settings, "catalogs") ?? {};
  if (!isMap(projects) || !Object.keys(projects).length || own(doc, "importers") !== undefined || own(doc, "snapshots") !== undefined) throw bad("it does not list the project's dependencies where this expects them");
  if (!isMap(packages)) throw bad("its packages are not written the way this expects");
  if (!isMap(settings) || !isMap(catalogs)) throw bad("its settings are not written the way this expects");

  // Packages belong in the list and nowhere else.
  const misplaced = (/** @type {any} */ o) => Object.keys(o).some((k) => k.includes("@"));
  if (misplaced(doc)) throw bad("it has a package outside its list of packages");

  /** @type {Map<string, LockEntry>} */
  const entries = new Map();
  /** @type {Map<string, import("./leftout.js").LeftOut>} */
  const leftOut = new Map();
  const listed = new Set();
  for (const [key, p] of Object.entries(packages)) {
    const ref = reference("", key);
    if (!ref) throw bad(`it is not clear which package ${quoted(key)} is`);
    if (!isMap(p) || misplaced(p)) throw bad(`the entry of ${quoted(key)} is not written the way this expects`);
    listed.add(`${ref.name}@${ref.version}`);
    if (!ref.version || !NPM_NAME.test(ref.name)) {
      const [name, from] = ref.version ? [ref.name, ref.version] : cutReference(key.split("(", 1)[0]);
      const reason = ref.version ? "name" : leftReason(from);
      if (reason) leftOut.set(`${name}@${from}`, { name, reason });
      continue;
    }
    const integrity = /sha512-[A-Za-z0-9+/=]+/.exec(str(own(p, "integrity")) || str(own(own(p, "resolution"), "integrity")));
    // What runs something at install is not said here, as in version 9.
    entries.set(`${ref.name}@${ref.version}`, { ...ref, resolved: "", integrity: integrity ? integrity[0] : "", runs: undefined });
  }
  /** @type {Direct[]} */
  const directs = [];
  for (const project of Object.values(projects)) {
    if (!isMap(project)) throw bad("a project's dependencies are not written the way this expects");
    for (const group of GROUPS) {
      const deps = own(project, group) ?? {};
      if (!isMap(deps)) throw bad("a project's dependencies are not written the way this expects");
      for (const [alias, dep] of Object.entries(deps)) {
        const ref = dependency(alias, dep, catalogs);
        if (!ref) throw bad(`it does not say which version of ${quoted(alias)} is installed`);
        if (!ref.version) continue;
        if (!listed.has(`${ref.name}@${ref.version}`)) throw bad(`it depends on ${quoted(`${ref.name}@${ref.version}`)} and does not list it`); // pnpm refuses it too
        directs.push(ref);
      }
    }
  }
  return { entries: [...entries.values()], directs, leftOut };
}

/**
 * The package a project's dependency leads to, with the version left empty when
 * it is not a registry package; null when the lockfile does not say. pnpm leaves
 * the version out when it follows from the specifier (implied_version.rs).
 * @param {string} alias @param {any} dep @param {any} catalogs
 */
function dependency(alias, dep, catalogs) {
  let [specifier, version] = specifierOf(dep);
  if (!version) {
    if (specifier.startsWith("workspace:")) return { name: "", version: "" };
    if (specifier.startsWith("catalog:")) {
      [specifier, version] = specifierOf(own(own(catalogs, specifier.slice(8) || "default"), alias));
      if (version && specifier.startsWith("npm:")) {
        // A catalog records the bare version of an alias.
        const target = specifier.slice(4), at = target.lastIndexOf("@");
        version = `${at > 0 ? target.slice(0, at) : target}@${version}`;
      }
    }
    version = version || specifier.replace(/^npm:/, "");
  }
  return reference(alias, version);
}

/** "^1.0.0" or {"specifier": "^1.0.0", "version": "1.2.3"}. @param {any} dep */
const specifierOf = (dep) => (typeof dep === "string" ? [dep, ""] : [str(own(dep, "specifier")), str(own(dep, "version"))]);

/**
 * "1.2.3" (of alias) or "name@1.2.3". The version is empty for a reference with a
 * scheme (link:, file:, https:, tool:), which is not a registry package; anything
 * else is null.
 * @param {string} alias @param {string} ref
 */
function reference(alias, ref) {
  const paren = ref.indexOf("(");
  if (paren > 0) ref = ref.slice(0, paren);
  if (alias && SEMVER.test(ref)) return { name: alias, version: ref };
  const npm = npmTarball(ref);
  if (npm) return npm;
  const at = ref.lastIndexOf("@");
  const name = ref.slice(0, Math.max(at, 0)), version = ref.slice(at + 1);
  if (name && SEMVER.test(version) && !name.includes(":") && name.lastIndexOf("@") <= 0) return { name, version };
  return ref.includes(":") ? { name: "", version: "" } : null;
}

/**
 * The text without the commas that only a closing bracket follows, in one pass. A
 * key written twice in one object is refused, since pnpm and this could each take
 * another one, and so is a document nested deeper than the format needs.
 * @param {string} text
 */
function strictJson(text) {
  /** @type {Array<Set<string> | null>} the keys of each open object; null for a list */
  const open = [];
  /** @type {string[]} */
  const parts = [];
  let from = 0;
  let comma = -1; // the last comma, while only blanks followed it
  let key = false; // the next string is a key
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === " " || c === "\t" || c === "\r" || c === "\n") continue;
    if (c === ",") {
      comma = i;
      key = true;
      continue;
    }
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      if (i >= text.length) throw bad("it ends inside a text");
      const keys = open[open.length - 1];
      if (key && keys) {
        let name;
        try {
          name = JSON.parse(text.slice(start, i + 1));
        } catch (e) {
          throw bad("a name in it is not valid JSON");
        }
        if (keys.has(name)) throw bad(`it holds ${quoted(name)} twice in one place`);
        keys.add(name);
      }
      key = false;
    } else if (c === "{" || c === "[") {
      if (open.length === MAX_NESTED) throw bad("it is nested deeper than pnpm writes it");
      key = c === "{";
      open.push(key ? new Set() : null);
    } else if (c === "}" || c === "]") {
      if (comma >= 0) {
        parts.push(text.slice(from, comma));
        from = comma + 1;
      }
      open.pop();
    }
    comma = -1;
  }
  parts.push(text.slice(from));
  return parts.join("");
}
