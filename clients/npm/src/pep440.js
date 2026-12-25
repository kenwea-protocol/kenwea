// Versions and specifiers of Python packages, as PEP 440 reads them.
//
// Only what a check needs: whether two spellings name the same release, and
// whether a version is one that a specifier allows. The answers were compared
// with the packaging library. clients/notary-py/src/kenwea_notary/_pep440.py is
// the same code in Python; its tests run both over the same input.

const VERSION = /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(alpha|a|beta|b|preview|pre|c|rc)[-_.]?(\d+)?)?(?:-(\d+)|[-_.]?(post|rev|r)[-_.]?(\d+)?)?(?:[-_.]?(dev)[-_.]?(\d+)?)?(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?$/;
/** @type {Record<string, number>} */
const PRE = { a: 0, alpha: 0, b: 1, beta: 1, c: 2, rc: 2, pre: 2, preview: 2 };
const CLAUSE = /^(~=|===|==|!=|<=|>=|<|>)\s*(\S+)$/;

/** @typedef {Array<number|bigint|string>} Key */
/** @typedef {{epoch: Key, release: Key, pre: Key, post: Key, dev: Key, local: Key[]}} Version */

/** @param {string} v @returns {Version|null} null when it is not a PEP 440 version */
function parse(v) {
  const m = v.length <= 200 ? VERSION.exec(v.trim().toLowerCase()) : null;
  if (!m) return null;
  const n = (/** @type {string|undefined} */ s) => BigInt(s || "0");
  /** @type {Key} */
  const release = m[2].split(".").map(n);
  while (release.length > 1 && release[release.length - 1] === 0n) release.pop();
  const post = m[5] !== undefined || m[6] !== undefined;
  const dev = m[8] !== undefined;
  // The first number places a part that is absent: a release comes after its
  // pre-releases and before its post-releases, and a dev release before all.
  return {
    epoch: [n(m[1])],
    release,
    pre: m[3] !== undefined ? [0, PRE[m[3]], n(m[4])] : [dev && !post ? -1 : 1],
    post: post ? [1, n(m[5] ?? m[7])] : [0],
    dev: dev ? [0, n(m[9])] : [1],
    local: m[10] === undefined ? [] : m[10].split(/[-_.]/).map((p) => (/^\d+$/.test(p) ? [1, n(p)] : [0, p])),
  };
}

/** @param {Key} a @param {Key} b @returns {number} */
function order(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/** @param {Version} a @param {Version} b @returns {number} the order without the local part */
function compare(a, b) {
  return order(a.epoch, b.epoch) || order(a.release, b.release) || order(a.pre, b.pre) || order(a.post, b.post) || order(a.dev, b.dev);
}

/** @param {Version} a @param {Version} b */
const sameLocal = (a, b) => a.local.length === b.local.length && a.local.every((p, i) => order(p, b.local[i]) === 0);
/** @param {Version} a @param {Version} b */
const sameBase = (a, b) => order(a.epoch, b.epoch) === 0 && order(a.release, b.release) === 0;
/** @param {Version} v */
const early = (v) => v.pre[0] !== 1 || v.dev[0] === 0;

/**
 * Whether two spellings name the same release. Spellings that PEP 440 does not
 * read are the same only when they are the same text.
 * @param {string} a @param {string} b
 */
export function sameVersion(a, b) {
  const [x, y] = [parse(a), parse(b)];
  return x && y ? compare(x, y) === 0 && sameLocal(x, y) : a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Whether a specifier such as ">=2.31,<3" allows this version.
 * @param {string} version @param {string} specifier
 * @returns {boolean|null} null: one of the two cannot be read here
 */
export function allows(version, specifier) {
  const v = parse(version);
  if (!v) return null;
  const answers = specifier.split(",").map((s) => s.trim()).filter(Boolean).map((s) => clause(version, v, s));
  if (answers.includes(false)) return false;
  return answers.length && !answers.includes(null) ? true : null;
}

/** @param {string} text @param {Version} v @param {string} said @returns {boolean|null} */
function clause(text, v, said) {
  const m = CLAUSE.exec(said);
  if (!m) return null;
  const [, op, of] = m;
  if (op === "===") return text.trim().toLowerCase() === of.toLowerCase();
  const wild = /^v?(?:\d+!)?\d+(?:\.\d+)*\.\*$/i.test(of);
  if (wild && op !== "==" && op !== "!=") return null;
  const s = parse(wild ? of.slice(0, -2) : of);
  if (!s || (s.local.length && op !== "==" && op !== "!=")) return null;
  // The number of release parts as written: ==1.0.* fixes two, 1.0 keeps one.
  const parts = (/^v?(?:\d+!)?(\d+(?:\.\d+)*)/i.exec(of) ?? ["", ""])[1].split(".").length;
  const starts = (/** @type {number} */ count) => order(v.epoch, s.epoch) === 0 &&
    Array.from({ length: count }, (_, i) => (v.release[i] ?? 0n) === (s.release[i] ?? 0n)).every(Boolean);
  const by = compare(v, s);
  switch (op) {
    case "==":
    case "!=": {
      const same = wild ? starts(parts) : by === 0 && (!s.local.length || sameLocal(v, s));
      return same === (op === "==");
    }
    case "~=": return parts < 2 ? null : by >= 0 && starts(parts - 1);
    case "<=": return by <= 0;
    case ">=": return by >= 0;
    // <3.0 leaves out 3.0rc1, and >3.0 leaves out 3.0.post1, though the order
    // alone would let them in.
    case "<": return by < 0 && !(early(v) && !early(s) && sameBase(v, s) && (s.post[0] === 0 || (order(v.pre, s.pre) === 0 && order(v.post, s.post) === 0)));
    default: return by > 0 && !(v.post[0] === 1 && s.post[0] === 0 && s.dev[0] === 1 && sameBase(v, s) && order(v.pre, s.pre) === 0);
  }
}
