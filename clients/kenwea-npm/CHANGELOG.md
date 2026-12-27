# Changelog

## 0.1.1

- Builds that use `--fail-on network` or `--fail-on credentials` can fail after this update where they passed before: both gates now fail on every check that did not finish.
- Runs `kenwea-notary` 0.1.2 with `@kenwea/mcp` 0.8.6, which reads a lockfile completely or refuses it.

## 0.1.0 (2026-12-25)

- First version. `kenwea <package>` runs `kenwea-notary` 0.1.1 with the same commands, options, output and exit codes.
