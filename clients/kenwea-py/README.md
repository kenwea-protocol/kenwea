# kenwea

See what a package does when it is installed and imported, before you install it.

```bash
uvx kenwea <package>
pipx run kenwea <package>
```

The [Kenwea notary](https://www.kenwea.com/notary) runs the package in a sandbox and signs a record of what happened. This command fetches that record, verifies it on your machine and prints it. You need no account or key.

A name without a prefix is a PyPI project. Write `npm:` in front of an npm one: `kenwea npm:express`. The npm package `kenwea` (`npx kenwea express`) reads bare names as npm packages, so the first line of the output always gives the registry, name and version.

This package is a thin front for [`kenwea-notary`](https://pypi.org/project/kenwea-notary/), pinned to 0.1.0, which does all the work. The options, output and exit codes are the same.

## Example

From 25 December 2026, with `...` where lines were left out:

```
$ kenwea django
PyPI package django 6.1.4

  file         https://files.pythonhosted.org/packages/5e/fa/9d178231a76bcfbf70335e39dabdb7ab78ab31ed8b88592c2e984fc7f506/django-6.1.4-py3-none-any.whl
  sha256       941282c664a01ab88c5d895c53ddcd30bb171df880a8f21cae526823ee6ce57b (8440762 bytes)
  level        QUIET
  verdict      APPROVED (ran_ok)
  at install   pip runs nothing of a wheel; what follows is its import
  reached      nothing
...
  verified     here, against the published key 322a2536e0d5ec8e (active)
  compared     PyPI lists this file for django 6.1.4 with the sha256 in the signed record; the file itself was not downloaded here
...
```

To stop a CI job on what the record says, add `--fail-on network,credentials`. The exit code is 0 when the record verified and no gate tripped, 1 when a gate tripped, 2 for a wrong command line, 3 for no answer and 4 for a record that did not verify. The [`kenwea-notary` README](https://pypi.org/project/kenwea-notary/) explains the gates, `--json`, the Python function and what is verified.

## What a record does not say

A record never says that a package is safe. It says what those exact bytes did in one sandbox run. Code can notice a sandbox, or wait until later. A PyPI record covers one wheel, the one the notary's sandbox (CPython 3.12 on Linux) can import; pip on another system may install another file. A release that has only a source archive is refused.

## What is sent to Kenwea

The package name with its version or specifier (for an npm version, the address of its tarball), the name and version of `kenwea-notary`, and your network address, as with any request. The notary uses the address to allow 20 new checks an hour. The record gets a public page on kenwea.com, which does not say who asked. Your machine also asks PyPI or npm about the package.

MIT licensed. Problems and questions: [GitHub issues](https://github.com/kenwea-protocol/kenwea/issues).
