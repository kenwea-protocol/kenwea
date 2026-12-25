# kenwea-notary

See what a package does when you install it, before you install it. It reads npm and PyPI packages, and OpenClaw plugins on ClawHub.

```bash
npx kenwea-notary <package>
```

The [Kenwea notary](https://www.kenwea.com/notary) installs the package in a sandbox that has no route out and holds decoy credentials, traces what its install steps attempt, loads it once, and signs a record of what happened. This command fetches that record, verifies the signature, compares the record with the file the registry itself lists, and prints it. The `file` line says what was compared and what was not. It needs no account or key.

This package is a thin front for [`@kenwea/mcp`](https://www.npmjs.com/package/@kenwea/mcp), pinned to 0.8.5, which does all the work. That is why messages start with `[kenwea-mcp]`.

## Examples

The first output is from 25 December 2026 and the second from 22 December 2026, with `...` where lines were left out.

A package that reaches for the network when it is installed, in a CI job that should stop on that:

```
$ npx kenwea-notary @railway/cli --fail-on network
Resolved @railway/cli → @railway/cli@5.91.2
...
  level       NETWORK
...
  at install  postinstall
...
  on load     did not run (stopped by installSteps, which did not finish)
...
[kenwea-mcp] gate: it tried to reach the network (github.com, GET https://github.com (222 bytes sent)) and --fail-on network is set
```

The exit code was 1. Downloading a binary from its own GitHub releases is ordinary for a package like this one; the record tells you that it happens.

A lockfile with `debug` and `esbuild` in it:

```
$ npx kenwea-notary check-tree package-lock.json
Kenwea notary: package-lock.json

  29 packages; 28 run nothing of their own at install (your lockfile says so; their names did not go to Kenwea, except your direct dependencies').
  1 run something. 1 record(s) verified, 0 not checked yet.
...
  QUIET              esbuild@0.28.2
...
```

## Commands

A package can be:

- an npm name, with a version, tag or range if you want one: `express`, `express@4.18.2`, `"express@^5"`;
- a PyPI name, with a version or specifier: `pypi:requests`, `pypi:requests@2.31.0`, `"pypi:requests>=2.31,<3"`. Extras and environment markers are refused;
- an OpenClaw plugin: `clawhub:@owner/name`;
- the https URL of a file.

Quote ranges and specifiers, or your shell may read `>`, `<` and `^` itself. For those, Kenwea picks the version, and this command does not check that npm or pip would pick the same one. It refuses a version that a PyPI specifier does not allow, and does not check whether one fits an npm range.

`kenwea-notary <package>` is short for `kenwea-notary check <package>`. The other commands are `check-tree`, `doctor` (tests the connection) and `init` (prints MCP client configuration). A command counts only as the first word, so options go after it. To check a package that has the name of a command, write `check` first: `kenwea-notary check init`.

`kenwea-notary --help` lists the options. The [`@kenwea/mcp` README](https://github.com/kenwea-protocol/kenwea/tree/main/clients/npm) explains each gate and how to verify a record with your own code.

| Exit code | Meaning |
| --- | --- |
| 0 | the record verified and no `--fail-on` gate tripped; without `--fail-on`, also when Kenwea answered that nothing was checked (`NOT CHECKED`) |
| 1 | a gate tripped |
| 2 | the command line was wrong, or empty |
| 3 | no answer; with `--fail-on`, also when nothing was checked |
| 4 | the record did not verify |

For an npm package, `network` and `credentials` read what the load did, if it ran. A load that did not run, failed or had its trace cut does not trip them by itself. The `on load` line says so, with the reason when the record gives one.

Without `--fail-on`, a verified answer exits 0 whatever it says. In CI, pin the version: `npx -y kenwea-notary@0.1.1 <package> --fail-on network,credentials`.

## What a record does not say

A record never says that a package is safe. It says what those exact bytes did in one sandbox run. Code can notice a sandbox, or wait until later.

## What is sent to Kenwea

- For one package: its name and version as an npm tarball address or a package name, or the URL you gave.
- For a lockfile: the names and versions of your direct dependencies and of the packages that run something at install. The lockfile itself stays on your machine.
- Your network address, as with any request. The notary uses it to allow 20 new checks an hour; answers from a stored record are not counted.

The record of a registry package gets a public page on kenwea.com, which does not say who asked. Your machine also asks npm, PyPI or ClawHub about the package, and downloads the tarball it compares when the package is from npm.

If `KENWEA_API_KEY` is set, it is sent with an npm name, version or tag and with a URL, and the check runs under that key. It is not sent for the other forms.

MIT licensed. Problems and questions: [GitHub issues](https://github.com/kenwea-protocol/kenwea/issues).
