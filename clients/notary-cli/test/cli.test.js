import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// The real cli.js beside a stub of @kenwea/mcp, under a path with a space.
const dir = mkdtempSync(join(tmpdir(), "kenwea notary "));
after(() => rmSync(dir, { recursive: true, force: true }));
for (const f of ["cli.js", "package.json"]) copyFileSync(fileURLToPath(new URL(`../${f}`, import.meta.url)), join(dir, f));
const stub = join(dir, "node_modules", "@kenwea", "mcp");
mkdirSync(join(stub, "src"), { recursive: true });
writeFileSync(join(stub, "package.json"), JSON.stringify({ name: "@kenwea/mcp", type: "module", exports: { ".": "./src/index.js" } }));
writeFileSync(join(stub, "src", "index.js"), "");
writeFileSync(
  join(stub, "src", "cli.js"),
  `import { fileURLToPath } from "node:url";
if (process.argv[1] !== fileURLToPath(import.meta.url)) throw new Error("argv[1] is " + process.argv[1]);
process.stdout.write(JSON.stringify(process.argv.slice(2)));
process.stderr.write("stub stderr");
process.exitCode = Number(process.env.STUB_EXIT || 0);
`,
);

const run = (args, env = {}) =>
  spawnSync(process.execPath, [join(dir, "cli.js"), ...args], { encoding: "utf8", env: { ...process.env, ...env } });

for (const [given, passed] of [
  [["debug"], ["check", "debug"]],
  [["@scope/pkg@1.2.3", "--fail-on", "network,credentials"], ["check", "@scope/pkg@1.2.3", "--fail-on", "network,credentials"]],
  [["express@^5"], ["check", "express@^5"]],
  [["pypi:requests>=2.31,<3"], ["check", "pypi:requests>=2.31,<3"]],
  [["clawhub:@owner/name"], ["check", "clawhub:@owner/name"]],
  [["--json", "debug"], ["check", "--json", "debug"]],
  [["check", "debug"], ["check", "debug"]],
  [["check", "init"], ["check", "init"]],
  [["check-tree", "my dir/package-lock.json"], ["check-tree", "my dir/package-lock.json"]],
  [["doctor"], ["doctor"]],
  [["init"], ["init"]],
  // Never the stdio proxy: these reach check, which refuses or checks a package.
  [["proxy"], ["check", "proxy"]],
  [["--json"], ["check", "--json"]],
  [[""], ["check", ""]],
]) {
  test(`${JSON.stringify(given)} runs ${JSON.stringify(passed)}`, () => {
    const r = run(given);
    assert.deepEqual(JSON.parse(r.stdout), passed);
    assert.equal(r.stderr, "stub stderr");
    assert.equal(r.status, 0);
  });
}

test("exit codes pass through", () => {
  for (const code of [0, 1, 2, 3, 4]) assert.equal(run(["debug"], { STUB_EXIT: String(code) }).status, code);
});

test("no arguments: help on stderr, exit 2", () => {
  const r = run([]);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^kenwea-notary:/);
});

test("--help and --version answer for this package", () => {
  assert.match(run(["check", "--help"]).stdout, /^kenwea-notary:/);
  assert.equal(run(["--version"]).stdout, "0.1.0 (@kenwea/mcp 0.8.4)\n");
});
