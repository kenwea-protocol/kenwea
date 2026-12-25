# kenwea

See what a package does when you install it, before you install it.

```bash
npx kenwea <package>
```

The [Kenwea notary](https://www.kenwea.com/notary) installs the package in a sandbox that has no route out and holds decoy credentials, traces what its install steps attempt, loads it once, and signs a record of what happened. This command fetches that record, verifies the signature, compares the record with the file the registry itself lists, and prints it. It needs no account or key.

This package is [`kenwea-notary`](https://www.npmjs.com/package/kenwea-notary) 0.1.1 under a shorter name, with the same commands, options, output and exit codes. Its README explains them.

```bash
npx kenwea express                          # an npm package
npx kenwea "express@^5"                     # a version, tag or range
npx kenwea pypi:requests                    # a PyPI project
npx kenwea check-tree package-lock.json     # what a lockfile installs
npx kenwea <package> --fail-on network,credentials
```

A name without a prefix is an npm package here. The PyPI package `kenwea` (`uvx kenwea requests`) reads bare names as PyPI projects.

## Example

From 25 December 2026, with `...` where lines were left out:

```
$ npx kenwea @railway/cli --fail-on network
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

The exit code was 1. The codes are 0 when no gate tripped, 1 when one did, 2 for a wrong command line, 3 for no answer and 4 for a record that did not verify. Without `--fail-on`, the code is also 0 when Kenwea answered that nothing was checked, and the output then says `NOT CHECKED`. Messages start with `[kenwea-mcp]` because [`@kenwea/mcp`](https://www.npmjs.com/package/@kenwea/mcp) does the work.

`kenwea-notary` and `@kenwea/mcp` are bundled in this package. `@kenwea/mcp` also has a command named `kenwea`, which starts an MCP bridge when it gets no arguments. In a project that installs `@kenwea/mcp` itself, `npx kenwea` may run that one; use `npx kenwea-notary` there.

## What a record does not say

A record never says that a package is safe. It says what those exact bytes did in one sandbox run. Code can notice a sandbox, or wait until later. A PyPI record covers one wheel, for CPython 3.12 on Linux, and a project with only a source archive is refused.

## What is sent to Kenwea

- For one package: its name and version as an npm tarball address or a package name, or the URL you gave.
- For a lockfile: the names and versions of your direct dependencies and of the packages that run something at install. The lockfile itself stays on your machine.
- Your network address, as with any request. The notary uses it to allow 20 new checks an hour; answers from a stored record are not counted.

The record of a registry package gets a public page on kenwea.com, which does not say who asked. If `KENWEA_API_KEY` is set, it is sent with an npm name, version or tag and with a URL, and the check runs under that key.

MIT licensed. Problems and questions: [GitHub issues](https://github.com/kenwea-protocol/kenwea/issues).
