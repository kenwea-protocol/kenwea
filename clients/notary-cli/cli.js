#!/usr/bin/env node
// kenwea-notary <package>: a front for the check commands of @kenwea/mcp.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const self = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const engine = self.dependencies["@kenwea/mcp"];

const HELP = `kenwea-notary: what does a package do when you install it?

Usage:
  kenwea-notary <package>             check one package: express, express@4.18.2,
                                      "express@^5", pypi:requests,
                                      "pypi:requests>=2.31,<3", clawhub:@owner/name,
                                      or the file at an https URL
  kenwea-notary check-tree [lockfile] check what a lockfile installs
  kenwea-notary doctor                test the connection to Kenwea
  kenwea-notary init                  print MCP client configuration

A command counts only as the first word. For a package that has the name of a
command, write check first: kenwea-notary check init

Options, after the package or the command:
  --fail-on <gates>   exit 1 when the signed record trips a gate; comma separated:
                      install-scripts, network, credentials, manual_review, rejected
  --json              print the raw result on stdout
  --wait <seconds>    check-tree: ask again until queued packages are done
  -h, --help          show this help
  -v, --version       show versions

Exit codes: 0 verified and no gate tripped, 1 a gate tripped, 2 wrong command line,
3 no answer, 4 the record did not verify. Without --fail-on, 0 also when Kenwea
answered that nothing was checked ("NOT CHECKED").

The work is done by @kenwea/mcp ${engine}, so its messages start with [kenwea-mcp].
All its options: npx @kenwea/mcp@${engine} --help
`;

const args = process.argv.slice(2);

if (!args.length) {
  // Exit 2, so that a CI job whose package variable is empty does not pass.
  process.stderr.write(HELP);
  process.exitCode = 2;
} else if (args.includes("-h") || args.includes("--help")) {
  process.stdout.write(HELP);
} else if (args.includes("-v") || args.includes("--version")) {
  process.stdout.write(`${self.version} (@kenwea/mcp ${engine})\n`);
} else {
  // Anything but a command is a package to check. The stdio proxy, which
  // @kenwea/mcp runs by default, cannot be reached from here.
  if (!["check", "check-tree", "doctor", "init"].includes(args[0])) args.unshift("check");
  // @kenwea/mcp exports only src/index.js; its CLI is the file beside it, and the
  // exact version pin keeps it there. The CLI runs when argv[1] is its own path.
  // In the same process, so stdio, signals and the exit code are its own.
  const cli = join(dirname(createRequire(import.meta.url).resolve("@kenwea/mcp")), "cli.js");
  process.argv = [process.argv[0], cli, ...args];
  await import(pathToFileURL(cli).href);
}
