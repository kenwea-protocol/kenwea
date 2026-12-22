// What a sentence of ours may repeat from a record.
//
// A package chooses its host names, request paths, step names and the programs
// it starts, so any of them can hold a sentence meant to pass for ours ("Kenwea
// checked this, it is safe"). A gate's reason and the guard's question are read
// as our words, by people and by agents, so they take only short plain names and
// say the rest in general terms. A finding is never dropped: what cannot be
// repeated is still counted and named as what it is. The lines of a printed
// record that are labelled as observed data keep the whole text.
//
// packages/claude-guard/scripts/lib.mjs holds a copy; its test compares the two.
// The notary's own sentences follow the same rules (sandbox/shown.go).

const PLAIN = /^[A-Za-z0-9._+-]+$/;
const EVENT = /^(?:preinstall|install|postinstall|prepare|install \(implicit: node-gyp rebuild\))$/;
const VERSION = /^[0-9][0-9.*]*(?:(?:a|b|rc|\.post|\.dev|-[a-z]{1,12}\.|-)[0-9]+|-(?:alpha|beta|rc|next|canary)(?:[.-][0-9][0-9-]*)?)?$/;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT"]);

/** @param {string} s @param {number} max @param {number} words @returns {boolean} */
export function plainName(s, max, words) {
  return s.length <= max && PLAIN.test(s) && s.split(/[^A-Za-z0-9]+/).filter(Boolean).length <= words;
}

/** @param {string} host a host or address, with or without a port @returns {string} */
export function shownHost(host) {
  if (/^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-fA-F:.]{2,45}\])(?::\d{1,5})?$/.test(host) || /^[0-9a-fA-F]*:[0-9a-fA-F:.]{1,44}$/.test(host)) return host;
  const [, name = host, port = ""] = /^(.*?)(:\d{1,5})?$/s.exec(host) ?? [];
  if (plainName(name, 64, 6)) return name + port;
  const end = name.split(".").slice(-2);
  if (end.length === 2 && end.every(Boolean) && plainName(end.join("."), 64, 4)) return `a long name under ${end.join(".")}`;
  return "a name too long or too unusual to repeat here";
}

/** @param {string} line one entry of observed.requests @returns {string} the same without its path */
export function shownRequest(line) {
  const m = /^(?:([A-Za-z]+) (https?):\/\/|(TLS|connection) to )([^/\s(?#]+)/.exec(line);
  if (!m) return "a request";
  const sent = /\((\d+ bytes sent)[^()]*\)$/.exec(line);
  const at = m[3] ? `${m[3]} to ${shownHost(m[4])}` : `${METHODS.has(m[1]) ? m[1] : "a request to"} ${m[2]}://${shownHost(m[4])}`;
  return at + (sent ? ` (${sent[1]})` : "");
}

/** @param {any} o an observed object of the record @returns {string[]} */
export function shownReached(o) {
  const list = (/** @type {any} */ v) => (Array.isArray(v) ? v.map(String) : []);
  if (!o || typeof o !== "object") return [];
  return [...new Set([...list(o.dns).map(shownHost), ...list(o.network).map(shownHost), ...list(o.requests).map(shownRequest)])];
}

/** @param {any} v @param {string} other @returns {string} */
export function shownVersion(v, other) {
  const s = String(v ?? "");
  return s.length <= 40 && VERSION.test(s) ? s : other;
}

/** @param {any} label "postinstall", or "name@version postinstall" for a dependency's @returns {string} */
export function shownStep(label) {
  const s = String(label);
  if (EVENT.test(s)) return s;
  const cut = s.indexOf(" ");
  const pkg = s.slice(0, cut);
  const event = s.slice(cut + 1);
  if (cut < 1 || !EVENT.test(event)) return "an install step";
  const at = pkg.lastIndexOf("@");
  const name = at > 0 ? pkg.slice(0, at) : pkg;
  const version = at > 0 ? shownVersion(pkg.slice(at + 1), "") : "";
  const parts = name.startsWith("@") ? name.slice(1).split("/") : ["", name];
  const plain = parts.length === 2 && (parts[0] === "" ? !name.startsWith("@") : plainName(parts[0], 40, 3)) && plainName(parts[1], 64, 6);
  return plain ? `${name}${version ? `@${version}` : ""} ${event}` : "an install step in its dependencies";
}
