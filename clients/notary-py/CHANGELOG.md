# Changelog

## 0.1.1

- Builds that use `--fail-on network` or `--fail-on credentials` can fail after this update where they passed before: both gates now fail on every check that did not finish. They follow `@kenwea/mcp` 0.8.6.

## 0.1.0 (2026-12-25)

- First version. `kenwea-notary <package>` fetches the Kenwea notary's signed record of a PyPI package, or of an npm one written `npm:<name>`, verifies it on your machine and prints it. `--fail-on` and the exit codes follow `@kenwea/mcp` 0.8.5.
