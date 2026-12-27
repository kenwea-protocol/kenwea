// What a lockfile names and this does not check.
//
// An entry that is not a package of the npm registry, or whose name is not one this
// reads, is kept with the reason. Its name is shown here and is not sent to Kenwea, and its address is not
// shown either, since that can hold a token. The server reads the same way
// (apps/api/internal/platform/sandbox/leftout.go): change both.

/** @typedef {{name: string, reason: string, runs?: boolean}} LeftOut */

// Names are lowercase today, but older ones are not, and case counts: JSONStream
// and jsonstream are two packages.
export const NPM_NAME = /^(@[A-Za-z0-9_~-][A-Za-z0-9._~-]*\/[A-Za-z0-9_~-]|[A-Za-z0-9~-])[A-Za-z0-9._~-]*$/;
export const SEMVER = /^\d{1,15}\.\d{1,15}\.\d{1,15}(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/; // npm refuses numbers over 2^53

const GIT = /^(git|github|gitlab|bitbucket|gist)[:+@]|^ssh:|^@?(https?:\/\/)?([^/@]*@)?((codeload|www)\.)?(github\.com|gitlab\.com|bitbucket\.org)[/:]|\.git(#|$)/;

// GitLab's own npm registry is no git address.
const GITLAB_REGISTRY = /^@?(https?:\/\/)?gitlab\.com\/api\/v4\/([^?#]*\/)?packages\/npm\//;

/**
 * Why a reference that is not a version of the npm registry is not checked, or ""
 * when it is the project's own folder.
 * @param {string} ref
 */
export function leftReason(ref) {
  const scheme = ref.split(":", 1)[0];
  if (["workspace", "link", "portal", "patch"].includes(scheme)) return "";
  if (scheme === "file" || scheme === "exec" || /^\.\.?\//.test(ref)) return "file";
  if (scheme === "tool" || scheme === "runtime") return "tool";
  if (GIT.test(ref) && !GITLAB_REGISTRY.test(ref)) return "git";
  return "address";
}

/**
 * leftReason for the address a package-lock.json or a yarn.lock v1 says a package
 * came from. An https address may be a mirror of npm, so only git and files are
 * told apart.
 * @param {string} resolved
 */
export function notFromNpm(resolved) {
  const reason = resolved ? leftReason(resolved) : "";
  return reason === "git" || reason === "file" ? reason : "";
}

/**
 * The package and version in npm's own address of a tarball, alone or after
 * a package name and an at sign: a package asked for that way is still that package. The
 * whole reference has to be that address, so null for another host, a port, a user,
 * a query, or this address inside the path of another one.
 * @param {string} ref
 * @returns {{name: string, version: string} | null}
 */
export function npmTarball(ref) {
  const npm = "https://registry.npmjs.org/";
  if (!ref.startsWith(npm)) {
    const [alias, address] = cutReference(ref);
    if (!NPM_NAME.test(alias) || !address.startsWith(npm)) return null;
    ref = address;
  }
  const path = ref.slice(npm.length), cut = path.indexOf("/-/");
  const name = path.slice(0, Math.max(cut, 0)), file = path.slice(cut + 3);
  const start = `${name.slice(name.lastIndexOf("/") + 1)}-`;
  if (!NPM_NAME.test(name) || !file.startsWith(start) || !file.endsWith(".tgz")) return null;
  const version = file.slice(start.length, -4);
  return SEMVER.test(version) ? { name, version } : null;
}

/**
 * Whether a project or a package asks for spec by a web address other than npm's.
 * What comes from there is no package of a mirror of npm.
 * @param {string} spec
 */
export function askedByAddress(spec) {
  return /^https?:/i.test(spec) && !npmTarball(spec);
}

/** @param {any} v */
const str = (v) => (typeof v === "string" ? v : "");
/** Every string in a value: overrides can be nested. @param {any} v @returns {string[]} */
const strings = (v) => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);

/**
 * What npm installs for the entries of a package-lock.json, by their place in it,
 * or why an entry is not checked. npm goes by the address where there is one,
 * whatever name and version stand beside it, and by name and version where there
 * is none. The overrides of the package.json can ask for an address too, and the
 * lockfile does not have them.
 * @param {Record<string, any>} packages
 * @param {string} [packageJson]
 * @returns {Map<string, {name: string, version: string, resolved: string, integrity: string, runs: boolean, reason: string}>}
 */
export function lockEntries(packages, packageJson) {
  let overrides;
  try {
    overrides = JSON.parse(packageJson || "{}").overrides;
  } catch (e) {
    /* npm does not install with such a file */
  }
  const asked = new Set(strings(overrides).filter(askedByAddress));
  for (const p of Object.values(packages)) {
    for (const group of p ? [p.dependencies, p.devDependencies, p.optionalDependencies, p.peerDependencies, p.acceptDependencies] : []) {
      for (const spec of Object.values(group || {})) if (typeof spec === "string" && askedByAddress(spec)) asked.add(spec);
    }
  }
  const out = new Map();
  for (const [key, p] of Object.entries(packages)) {
    const at = key.lastIndexOf("node_modules/"), odd = at < 0 && key.includes("\\"); // node_modules\name, which npm on Windows installs
    const resolved = str(p && p.resolved);
    // The project itself or a folder of it, or nothing npm installs.
    if (!key || (at < 0 && !odd) || !p || p.link || (!p.version && !resolved)) continue;
    const { name, version } = npmTarball(resolved) || { name: str(p.name) || (odd ? key : key.slice(at + "node_modules/".length)), version: String(p.version || "") };
    const runs = p.hasInstallScript === true;
    let reason = notFromNpm(resolved);
    if (!reason && asked.has(resolved)) reason = "address";
    if (!reason && p.inBundle && runs && bundledByPackage(packages, key)) reason = "bundle";
    if (!reason && (odd || !SEMVER.test(version) || !NPM_NAME.test(name))) reason = "name";
    out.set(key, { name, version, resolved, integrity: str(p.integrity), runs, reason });
  }
  return out;
}

/**
 * Whether npm takes a bundled entry out of the tarball of a package above it. What
 * the project itself bundles is fetched as any other.
 * @param {Record<string, any>} packages @param {string} key
 */
function bundledByPackage(packages, key) {
  for (;;) {
    const at = key.lastIndexOf("/node_modules/");
    if (at < 0 || !key.slice(0, at).includes("node_modules/")) return false;
    key = key.slice(0, at);
    if (Object.hasOwn(packages, key) && packages[key] && !packages[key].inBundle) return true;
  }
}

/** Two hashes of one kind that differ. @param {string} a @param {string} b */
export function otherBytes(a, b) {
  return !!a && !!b && a.split("-", 1)[0] === b.split("-", 1)[0] && a !== b;
}

/** "name@reference", split at the @ that ends the name. @param {string} s @returns {[string, string]} */
export function cutReference(s) {
  const at = s.indexOf("@", 1);
  return at < 0 ? ["", s] : [s.slice(0, at), s.slice(at + 1)];
}

/** @type {Array<[string, string]>} */
const WORDS = [
  ["git", "from git"],
  ["file", "from a file or folder"],
  ["address", "from a web address or another registry"],
  ["tool", "a tool such as Node.js"],
  ["name", "with a name or version this does not read"],
  ["bundle", "that runs something at install and comes inside the tarball of another package"],
];

/** "2 from git, 1 from a file or folder". @param {LeftOut[]} left */
export function leftOutWords(left) {
  return WORDS.map(([reason, words]) => [left.filter((l) => l.reason === reason).length, words]).filter(([n]) => n).map(([n, words]) => `${n} ${words}`).join(", ");
}
