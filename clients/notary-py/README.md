# kenwea-notary

See what a package does when it is installed and imported, before you install it. Works for PyPI and npm packages.

```bash
uvx kenwea-notary <package>
pipx run kenwea-notary <package>
```

The [Kenwea notary](https://www.kenwea.com/notary) unpacks the package in a sandbox that has no route out and holds decoy credentials, runs what an install would run, imports it once, and signs a record of what happened. This command fetches that record, verifies the signature on your machine, checks that the record is about the file the registry lists, and prints it. You need no account or key. It has no dependencies and runs on Python 3.9 or newer.

## A name without a prefix means PyPI

| You write | It checks |
| --- | --- |
| `requests`, `pypi:requests` | the current version on PyPI |
| `requests==2.31.0`, `requests@2.31.0` | that version on PyPI |
| `"requests>=2.31,<3"` | the version Kenwea picks for that specifier |
| `npm:express`, `npm:@scope/name@1.2.3`, `npm:express@latest` | that npm package |
| `"npm:express@^5"` | the npm version Kenwea picks for that range |

The npm command `npx kenwea-notary` reads the same bare names as npm packages, so the first line of the output always gives the registry, name and version the record is about. When PyPI does not have a name, the message says how to ask for the npm one.

Quote specifiers and ranges, or your shell may read `>`, `<` and `^` itself. Extras (`requests[socks]`) and environment markers are refused, because the notary would not install what they add. This command does not read lockfiles, addresses or ClawHub plugins; `npx kenwea-notary` does.

## Examples

Both outputs are from 25 December 2026, with `...` where lines were left out.

```
$ kenwea-notary requests
PyPI package requests 2.34.2

  file         https://files.pythonhosted.org/packages/a0/f4/c67b0b3f1b9245e8d266f0f112c500d50e5b4e83cb6f3b71b6528104182a/requests-2.34.2-py3-none-any.whl
  sha256       2a0d60c172f83ac6ab31e4554906c0f3b3588d37b5cb939b1c061f4907e278e0 (73075 bytes)
  level        QUIET
  verdict      APPROVED (ran_ok)
  at install   pip runs nothing of a wheel; what follows is its import
  reached      nothing
  started      python3
  look at      nothing else in the record (rule odd-1)
  signed       2026-12-25T20:21:40Z, checker 2026-12-28.1; a stored record, nothing ran now
  verified     here, against the published key 322a2536e0d5ec8e (active)
  compared     PyPI lists this file for requests 2.34.2 with the sha256 in the signed record; the file itself was not downloaded here
  record       https://www.kenwea.com/notary/r/505803087858efde4e02925c62a57d25
...
```

An npm package that downloads a program when it is installed, in a CI job that should stop on that:

```
$ kenwea-notary npm:@railway/cli --fail-on network
npm package @railway/cli 5.91.2
...
  level        NETWORK
  verdict      MANUAL_REVIEW (install_step_failed)
  at install   postinstall
  reached      github.com, GET https://github.com/railwayapp/cli/releases/download/v5.91.2/railway-v5.91.2-x86_64-unknown-linux-musl.tar.gz (222 bytes sent, read inside TLS)
...
  on load      did not run (stopped by installSteps, which did not finish)
...
[kenwea-notary] gate: it tried to reach the network (github.com, GET https://github.com (222 bytes sent)) and --fail-on network is set
```

The exit code was 1. Downloading a program from its own GitHub releases is ordinary for a package like this one; the record tells you that it happens.

## In CI

`--fail-on` takes one or more gates, separated by commas:

| Gate | Fails when the signed record says |
| --- | --- |
| `install-scripts` | the package or its dependencies run something at install |
| `network` | an install step or the import tried to reach the network, or to send a credential |
| `credentials` | an install step or the import opened or tried to send a decoy credential |
| `manual_review` | the verdict is `manual_review` or `rejected` |
| `rejected` | the verdict is `rejected` |

Gates read only the signed part of the record. A record that does not hold what a gate needs fails it, for example when the install steps of an npm package ran out of time.

A wheel's import has to finish under a whole trace, or `network` and `credentials` fail. For an npm package, `network` and `credentials` read what the load did, if it ran. A load that did not run, failed or had its trace cut does not trip them by itself. The `on load` line says so, with the reason when the record gives one. In `--json` that line is `onLoad`.

| Exit code | Meaning |
| --- | --- |
| 0 | the record verified, and no gate tripped |
| 1 | a gate tripped |
| 2 | the command line was wrong, or empty |
| 3 | no answer: the name is not known, nothing was checked, or a server could not be reached |
| 4 | a record came back and did not verify, or is about something else |

Without `--fail-on`, a verified record exits 0 whatever it says. In CI, pin the version: `uvx kenwea-notary@0.1.0 <package> --fail-on network,credentials`.

`--json` prints one object on stdout for exit codes 0, 1, 3 and 4. Read `verified` first. `facts` holds the signed record, and is `null` unless it verified. The npm command prints a different object.

A new check can take a minute or more. While it runs, the command asks again for up to about four minutes, then exits 3; ask again later to collect the record.

## From Python

```python
from kenwea_notary import check

result = check("requests>=2.31,<3", fail_on=["network", "credentials"])
if result.verified:
    print(result.version, result.facts["level"], result.refusals)
else:
    print(result.exit_code, result.problem)
```

`check` raises `UsageError`, a `ValueError`, for a name or a gate it cannot read. Everything else is in the result.

## What is verified

1. The Ed25519 signature, over the exact payload Kenwea returned, with the key the record names in [Kenwea's published key list](https://www.kenwea.com/.well-known/kenwea-attestation-keys.json). A revoked key is refused. The list is fetched each time over https, and no key is built into this package.
2. The record is about the package and version you asked for.
3. For PyPI, that PyPI lists the signed file for that version with the signed sha256. The file is not downloaded.
4. For npm, the tarball is downloaded and compared with the registry's integrity hash and the signed sha256.

When Kenwea picks the version for a specifier or range, this command does not check that pip or npm would pick the same one. A version that a PyPI specifier does not allow is exit code 4. Whether a version fits an npm range is not checked. The `compared` line says what was not checked. The `Kenwea adds` line, the `record` link and the note that a record was stored are not signed.

## What a record does not say

A record never says that a package is safe. It says what those exact bytes did in one sandbox run. Code can notice a sandbox, or wait until later.

A PyPI record covers one wheel, the one the notary's sandbox (CPython 3.12 on Linux) can import. pip on another system or Python version may install another file of the same release. A release that has only a source archive is refused with exit code 3, because the notary does not run `setup.py`.

## What is sent to Kenwea

- The package name with its version, specifier or range, or for an npm version the address of its tarball.
- The name and version of this tool.
- Your network address, as with any request. The notary uses it to allow 20 new checks an hour; answers from a stored record are not counted.

The record of a registry package gets a public page on kenwea.com, which does not say who asked. Your machine also asks PyPI or npm about the package. No API key is read or sent.

`--url` or `KENWEA_MCP_URL` points the command at another notary. Its records must still be signed by a key in Kenwea's list.

MIT licensed. Problems and questions: [GitHub issues](https://github.com/kenwea-protocol/kenwea/issues).
