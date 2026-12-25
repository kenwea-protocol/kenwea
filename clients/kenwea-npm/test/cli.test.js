import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// The real cli.js beside a stub of kenwea-notary, under a path with a space.
const dir = mkdtempSync(join(tmpdir(), "kenwea npm "));
after(() => rmSync(dir, { recursive: true, force: true }));
for (const f of ["cli.js", "package.json"]) copyFileSync(fileURLToPath(new URL(`../${f}`, import.meta.url)), join(dir, f));
const stub = join(dir, "node_modules", "kenwea-notary");
mkdirSync(stub, { recursive: true });
writeFileSync(join(stub, "package.json"), JSON.stringify({ name: "kenwea-notary", type: "module" }));
writeFileSync(join(stub, "cli.js"), `process.stdout.write(JSON.stringify(process.argv.slice(2)));
process.exitCode = Number(process.env.STUB_EXIT || 0);
`);

const run = (args, env = {}) =>
  spawnSync(process.execPath, [join(dir, "cli.js"), ...args], { encoding: "utf8", env: { ...process.env, ...env } });

test("arguments pass through untouched", () => {
  for (const args of [["debug"], ["express@^5", "--fail-on", "network,credentials"], ["check-tree", "my dir/package-lock.json"], ["doctor"], [""]]) {
    const r = run(args);
    assert.deepEqual(JSON.parse(r.stdout), args);
    assert.equal(r.stderr, "");
  }
});

test("exit codes pass through", () => {
  for (const code of [0, 1, 2, 3, 4]) assert.equal(run(["debug"], { STUB_EXIT: String(code) }).status, code);
});

test("help and version say whose they are, on the stream they belong to", () => {
  assert.match(run(["--help"]).stdout, /^kenwea runs kenwea-notary\./);
  assert.match(run([]).stderr, /^kenwea runs kenwea-notary\./);
  assert.equal(run([]).stdout, "[]");
  assert.equal(run(["--version"]).stdout, 'kenwea 0.1.0, kenwea-notary ["--version"]');
});

// @kenwea/mcp has a command named kenwea too. Installed beside this package, it can
// take that name in node_modules/.bin; bundled inside, it cannot.
test("the engine is bundled, at the version that is pinned", () => {
  const read = (f) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"));
  const pkg = read("package.json");
  assert.deepEqual(pkg.bundleDependencies, Object.keys(pkg.dependencies));
  const { packages } = read("package-lock.json");
  assert.equal(packages["node_modules/kenwea-notary"].version, pkg.dependencies["kenwea-notary"]);
  for (const [path, entry] of Object.entries(packages)) if (path) assert.equal(entry.inBundle, true, path);
});
