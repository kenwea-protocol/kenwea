import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readDirects } from "../src/directs.js";
import { readAnyLockfile, runCheckTree } from "../src/tree.js";

// What pnpm 12 writes in a project that pins its pnpm: first pnpm's own packages.
const own = `---
lockfileVersion: '9.0'

importers:

  .:
    configDependencies: {}
    packageManagerDependencies:
      pnpm:
        specifier: 12.31.0
        version: 12.31.0

packages:

  '@pnpm/exe.linux-x64@12.31.0':
    resolution: {integrity: sha512-ZW52}
    cpu: [x64]
    os: [linux]

  pnpm@12.31.0:
    resolution: {integrity: sha512-cG5w}
    hasBin: true

snapshots:

  pnpm@12.31.0:
    optionalDependencies:
      '@pnpm/exe.linux-x64': 12.31.0

---
`;

// A project in lockfileVersion 13.0, cut from what pnpm 12.31.0 wrote.
const pnpm13 = `{
	"lockfileVersion": "13.0",

	"settings": {
		"autoInstallPeers": true,
		"catalogs": {
			"default": {
				"cat-alias": {
					"specifier": "npm:is-odd@^3.0.0",
					"version": "3.0.1",
				},
				"typescript": "5.6.3",
			},
			"test": {
				"vitest": {
					"specifier": "^2.1.0",
					"version": "2.1.9",
				},
			},
		},
	},

	"projects": {
		".": {
			"dependencies": {
				"exact": "npm:left-pad@1.3.0",
				"gitdep": {
					"specifier": "github:jonschlinkert/is-number#7.0.0",
					"version": "is-number@https://codeload.github.com/jonschlinkert/is-number/tar.gz/98e8ff1",
				},
				"lodash": "4.17.21",
				"react-dom": {
					"specifier": "^18.3.0",
					"version": "18.3.1",
					"with": {
						"react": "18.3.1",
					},
				},
				"slashy": {
					"specifier": "npm:slash@^3.0.0",
					"version": "slash@3.0.0",
				},
			},
			"devDependencies": {
				"cat-alias": "catalog:",
				"node": "tool:26.15.1",
				"typescript": "catalog:",
				"vitest": "catalog:test",
			},
		},

		"packages/a": {
			"name": "@w/a",
			"dependencies": {
				"@w/b": "workspace:*",
				"local": "link:../local",
			},
			"optionalDependencies": {
				"esbuild": {
					"specifier": "^0.25.0",
					"version": "0.25.12",
				},
			},
		},
	},

	"packages": {
		"@w/injected@file:packages/injected": {},

		"esbuild@0.25.12": {
			"integrity": "sha512-ZXNi",
			"hasBin": true,
			"optional": true,
		},

		"is-number@https://codeload.github.com/jonschlinkert/is-number/tar.gz/98e8ff1": {
			"resolution": {
				"tarball": "https://codeload.github.com/jonschlinkert/is-number/tar.gz/98e8ff1",
			},
			"version": "7.0.0",
		},

		"is-odd@3.0.1": {
			"integrity": "sha512-b2Rk",
		},

		"left-pad@1.3.0": {
			"integrity": "sha512-bGVm",
		},

		"lodash@4.17.21": {
			"resolution": {
				"tarball": "https://npm.example/lodash-4.17.21.tgz",
			},
			"integrity": "sha512-bG9k",
		},

		"node@tool:26.15.1": {
			"version": "26.15.1",
		},

		"react-dom@18.3.1": {
			"integrity": "sha512-cmVh",
			"peerDependencies": {
				"react": {
					"specifier": "^18.3.1",
					"version": "18.3.1",
				},
			},
		},

		"slash@3.0.0": {
			"integrity": "sha512-c2xh",
		},

		"typescript@5.6.3": {
			"integrity": "sha512-dHlw",
		},

		"vitest@2.1.9": {
			"integrity": "sha512-dml0",
		},
	},
}
`;

const pnpm9 = "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      lodash:\n        specifier: ^4.17.21\n        version: 4.17.21\n\npackages:\n\n  lodash@4.17.21:\n    resolution: {integrity: sha512-y}\n";

const OWN = ["@pnpm/exe.linux-x64@12.31.0 sha512-ZW52", "pnpm@12.31.0 sha512-cG5w"];
const PROJECT = ["esbuild@0.25.12 sha512-ZXNi", "is-odd@3.0.1 sha512-b2Rk", "left-pad@1.3.0 sha512-bGVm", "lodash@4.17.21 sha512-bG9k", "react-dom@18.3.1 sha512-cmVh", "slash@3.0.0 sha512-c2xh", "typescript@5.6.3 sha512-dHlw", "vitest@2.1.9 sha512-dml0"];
const DIRECTS = PROJECT.map((p) => p.split(" ")[0]);

/** @param {string} text */
function read(text) {
  const r = readAnyLockfile(text);
  if (!r.ok) throw new assert.AssertionError({ message: `lockfile not read: ${r.error}` });
  assert.equal(r.format, "pnpm-lock.yaml");
  assert.ok(r.entries.every((e) => e.runs === undefined), "neither version says what runs at install");
  return { entries: r.entries.map((e) => `${e.name}@${e.version} ${e.integrity}`).sort(), directs: readDirects(text, r.format).map((d) => `${d.name}@${d.version}`) };
}

test("the project's packages are read after pnpm's own", () => {
  assert.deepEqual(read(own + pnpm13), { entries: [...OWN, ...PROJECT].sort(), directs: DIRECTS });
  assert.deepEqual(read("\uFEFF" + (own + pnpm13).replace(/\n/g, "\r\n")), { entries: [...OWN, ...PROJECT].sort(), directs: DIRECTS });
  assert.deepEqual(read(pnpm13), { entries: PROJECT, directs: DIRECTS });
  assert.deepEqual(read(JSON.stringify(JSON.parse(pnpm13.replace(/,(\s*[}\]])/g, "$1")))), { entries: PROJECT, directs: DIRECTS });
  assert.deepEqual(read(own + pnpm9), { entries: [...OWN, "lodash@4.17.21 sha512-y"].sort(), directs: ["lodash@4.17.21"] });
});

test("a file that would be read in part is refused with a sentence", () => {
  const swap = (/** @type {string} */ from, /** @type {string} */ to) => {
    assert.ok(pnpm13.includes(from), from);
    return own + pnpm13.replace(from, () => to);
  };
  /** @type {Array<[string, string, string]>} */
  const cases = [
    ["a later version", swap('"13.0"', '"14.0"'), 'lockfileVersion "14.0"'],
    ["13.0 in block YAML", `${own}lockfileVersion: '13.0'\n\npackages:\n\n  lodash@4.17.21:\n    integrity: sha512-x\n`, 'lockfileVersion "13.0"'],
    ["version 7", pnpm9.replace("9.0", "7.0"), 'lockfileVersion "7.0"'],
    ["version 9 as JSON", swap('"13.0"', '"9.0"'), 'lockfileVersion "9.0"'],
    ["three documents", `${own}${pnpm13}---\n${pnpm9}`, "holds 3 documents"],
    ["the version comes later", `${own}settings:\n  x: 1\n\n${pnpm9}`, "lockfileVersion"],
    ["cut short", own + pnpm13.slice(0, pnpm13.length / 2), "could not be read"],
    ["packages twice", swap("\n}\n", '\n\t"packages": {},\n}\n'), '"packages" twice'],
    ["packages twice, escaped", swap("\n}\n", '\n\t"pack\\u0061ges": {},\n}\n'), '"packages" twice'],
    ["no packages section", swap('"packages": {', '"Packages": {'), "could not be read"],
    ["a package outside the list", swap("\n}\n", '\n\t"x@1.0.0": {},\n}\n'), "outside its list"],
    ["no projects", swap('"projects": {', '"importers": {'), "dependencies"],
    ["a range for a version", swap('"lodash": "4.17.21"', '"lodash": "^4.17.21"'), '"lodash"'],
    ["a catalog it does not have", swap('"catalog:test"', '"catalog:constructor"'), '"vitest"'],
    ["a name that cannot be split", swap('"is-odd@3.0.1": {', '"is-odd": {'), '"is-odd"'],
    ["nested without end", `${own}{"lockfileVersion": "13.0", "x": ${"[".repeat(1 << 20)}`, "nested deeper"],
    ["an unfinished merge", pnpm9.replace("  lodash@4.17.21:\n", "<<<<<<< ours\n  lodash@4.17.21:\n"), "git merge"],
    ["packages on one line", "lockfileVersion: '9.0'\n\npackages: {lodash@4.17.21: {resolution: {integrity: sha512-x}}}\n", "packages section"],
    ["a package on one line", "lockfileVersion: '9.0'\n\npackages:\n\n  lodash@4.17.21: {resolution: {integrity: sha512-x}}\n", "packages section"],
    ["packages twice in version 9", `${pnpm9}\npackages:\n\n  evil@1.0.0:\n    resolution: {integrity: sha512-x}\n`, "packages section"],
    ["a later npm", '{"lockfileVersion":5,"packages":{"":{},"node_modules/a":{"version":"1.0.0"}}}', "lockfileVersion 5"],
    ["pnpm's, with the version last", '{"packages":{"a@1.0.0":{}},"projects":{".":{}},"lockfileVersion":"13.0"}', "lockfileVersion 13.0"],
  ];
  for (const [name, text, says] of cases) {
    const r = readAnyLockfile(text);
    assert.equal(r.ok, false, name);
    if (!r.ok) assert.ok(r.error.includes(says), `${name}: ${r.error}`);
    assert.deepEqual(readDirects(text, "pnpm-lock.yaml"), [], name);
  }
});

test("a hostile file is refused quickly", () => {
  const head = '{"lockfileVersion": "13.0", "projects": {".": {}}, "packages": {';
  for (const body of [", ".repeat(4 << 20), '"a": {}, '.repeat(1 << 20), " ".repeat(8 << 20)]) {
    const start = Date.now();
    assert.equal(readAnyLockfile(head + body).ok, false);
    assert.ok(Date.now() - start < 5000);
  }
  const start = Date.now();
  readAnyLockfile(`${pnpm9}# ${" ".repeat(1_000_000)}x\n`);
  assert.ok(Date.now() - start < 5000);
});

test("check-tree asks about the project, and exits 2 without asking when it cannot read it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kenwea-pnpm-"));
  try {
    const file = join(dir, "pnpm-lock.yaml");
    /** @type {string[]} */
    const asked = [];
    /** @type {any} */
    let sent = null;
    /** @type {typeof fetch} */
    const registryFetch = async (input) => {
      const id = decodeURIComponent(String(input).replace("https://registry.npmjs.org/", ""));
      asked.push(id);
      const at = id.lastIndexOf("/");
      return new Response(JSON.stringify({ version: id.slice(at + 1), scripts: id.startsWith("esbuild/") ? { postinstall: "node install.js" } : {} }));
    };
    /** @type {typeof fetch} */
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(String(init && init.body));
      if (body.method === "tools/call") sent = body.params.arguments;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ packages: [] }) }] } }), { headers: { "content-type": "application/json" } });
    };
    let err = "";
    const sink = /** @type {any} */ ({ write: () => true });
    const io = { fetchImpl, registryFetch, stdout: sink, stderr: /** @type {any} */ ({ write: (/** @type {string} */ s) => (err += s) }) };
    const config = /** @type {any} */ ({ url: "https://mcp.example/mcp", timeoutMs: 1000 });

    await writeFile(file, own + pnpm13);
    await runCheckTree(config, file, io, {});
    assert.ok(asked.includes("vitest/2.1.9"), "the project's packages are asked about");
    assert.deepEqual(sent.packages, [{ name: "esbuild", version: "0.25.12", hasInstallScript: true }]);
    assert.deepEqual(sent.directs.map((/** @type {any} */ d) => `${d.name}@${d.version}`), DIRECTS);

    asked.length = 0;
    sent = null;
    await writeFile(file, own + pnpm13.replace('"13.0"', '"14.0"'));
    assert.equal((await runCheckTree(config, file, io, {})).code, 2);
    assert.match(err, /nothing in it was checked/);
    assert.deepEqual([asked, sent], [[], null]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// pnpm writes one layout, and any other refuses the file. A name over 1,024
// characters is read as pnpm writes it.
test("every line of a pnpm-lock.yaml is read or the file is refused", () => {
  const six = "lockfileVersion: '6.0'\n\ndependencies:\n  a:\n    specifier: ^1.0.0\n    version: 1.0.0(b@2.0.0)\n  other:\n    specifier: npm:real@^3.0.0\n    version: /real@3.0.0\n  mine:\n    specifier: link:../@me/mine\n    version: link:../@me/mine\n\npackages:\n\n"
    + "  /a@1.0.0(b@2.0.0):\n    resolution: {integrity: sha512-aa}\n    dev: false\n\n";
  const long = `/c@4.0.0(${"d@1.0.0".repeat(200)})`;
  const text = `${six}  ? ${long}\n  : resolution: {integrity: sha512-cc}\n    requiresBuild: true\n\n  ? /e@5.0.0\n  : requiresBuild: true\n    resolution: {integrity: sha512-ee}\n\n  /f@6.0.0:\n    deprecated: |-\n      it says\n      requiresBuild: true\n    dev: true\n`;
  const r = readAnyLockfile(text);
  assert.ok(r.ok);
  assert.deepEqual(r.entries.map((e) => `${e.name}@${e.version} ${e.integrity} ${e.runs}`), ["a@1.0.0 sha512-aa false", "c@4.0.0 sha512-cc true", "e@5.0.0 sha512-ee true", "f@6.0.0  false"]);
  const directs = (/** @type {string} */ t) => readDirects(t, "pnpm-lock.yaml").map((d) => `${d.name}@${d.version}`);
  assert.deepEqual(directs(text), ["a@1.0.0", "real@3.0.0"]);
  assert.deepEqual(directs("lockfileVersion: 5.4\n\ndependencies:\n  other: /@s/real/3.0.0_b@2.0.0\n  a: 1.0.0_b@2.0.0\n"), ["@s/real@3.0.0", "a@1.0.0"]);
  assert.deepEqual(directs("lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      other:\n        specifier: npm:@s/real@3\n        version: '@s/real@3.0.0(b@2.0.0)'\n"), ["@s/real@3.0.0"]);

  const in13 = (/** @type {string} */ packages) => `{"lockfileVersion": "13.0", "projects": {".": {"dependencies": {"a": "1.0.0"}}}, "packages": {"a@1.0.0": {}${packages}}`;
  /** @type {Array<[string, string, string]>} */
  const cases = [
    ["a blank before the colon of a section", pnpm9.replace("packages:", "packages :"), "not written the way pnpm writes it"],
    ["a section in quotes", pnpm9.replace("packages:", '"packages":'), "not written the way pnpm writes it"],
    ["a section after ? ", pnpm9.replace("packages:", "? packages\n:"), "not written the way pnpm writes it"],
    ["a name with an escape", `${pnpm9}\n  "c\\x6Fre-js@3.30.0":\n    resolution: {integrity: sha512-x}\n`, "packages section"],
    ["a blank before the colon of a package", `${pnpm9}\n  evil@1.0.0 :\n    resolution: {integrity: sha512-x}\n`, "packages section"],
    ["an anchor", `${pnpm9}\n  &a evil@1.0.0:\n    resolution: {integrity: sha512-x}\n`, "packages section"],
    ["? without its value", `${pnpm9}\n  ? evil@1.0.0\n`, "packages section"],
    ["a value without its ?", `${pnpm9}\n  : resolution: {integrity: sha512-x}\n`, "packages section"],
    ["set in by three", `${pnpm9}\n   evil@1.0.0:\n     resolution: {integrity: sha512-x}\n`, "packages section"],
    ["a line break of its own", `${pnpm9}\n  a@1.0.0:\r  evil@1.0.0:\n    resolution: {integrity: sha512-x}\n`, "line break"],
    ["a v before the version", `${pnpm9}\n  evil@v1.0.0:\n    resolution: {integrity: sha512-x}\n`, '"evil@v1.0.0"'],
    ["an empty prerelease", `${pnpm9}\n  evil@1.0.0-:\n    resolution: {integrity: sha512-x}\n`, '"evil@1.0.0-"'],
    ["a version of 20 digits", `${pnpm9}\n  evil@1.0.12345678901234567890:\n    resolution: {integrity: sha512-x}\n`, "evil@1.0.1234"],
    ["a snapshot it cannot name", `${pnpm9}\nsnapshots:\n\n  evil: {}\n`, '"evil"'],
    ["a snapshot written another way", `${pnpm9}\nsnapshots:\n\n  evil@1.0.0: {dependencies: {}}\n`, "snapshots section"],
    ["a dependency on one line", pnpm9.replace("    dependencies:\n", "    devDependencies: {evil: {specifier: 1.0.0, version: 1.0.0}}\n    dependencies:\n"), "importers section"],
    ["a dependency it cannot name", pnpm9.replace("version: 4.17.21", "version: v4"), '"v4"'],
    ["requiresBuild written another way", `${six}  /e@5.0.0:\n    requiresBuild: !!bool true\n`, "packages section"],
    ["13.0: a v before the version", in13(', "evil@v1.0.0": {}}'), "evil@v1.0.0"],
    ["13.0: an empty prerelease", in13(', "evil@1.0.0-": {}}'), "evil@1.0.0-"],
    ["13.0: a version of 20 digits", in13(', "evil@1.0.12345678901234567890": {}}'), "evil@1.0.1234"],
    ["13.0: snapshots that are null", in13('}, "snapshots": null'), "could not be read"],
    ["13.0: a dependency that is not listed", in13("}").replace('"a": "1.0.0"', '"a": "2.0.0"'), '"a@2.0.0" and does not list it'],
    ["13.0: an unfinished merge", own + pnpm13.replace('\t"packages"', '<<<<<<< HEAD\n\t"packages"'), "git merge"],
  ];
  for (const [name, t, says] of cases) {
    const got = readAnyLockfile(t);
    assert.equal(got.ok, false, name);
    if (!got.ok) assert.ok(got.error.includes(says), `${name}: ${got.error}`);
    assert.deepEqual(readDirects(t, "pnpm-lock.yaml"), [], name);
  }
});
