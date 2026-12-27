# Changelog

## 0.1.2

- Builds that use `--fail-on network` or `--fail-on credentials` can fail after this update where they passed before: both gates now fail on every check that did not finish.
- Runs `@kenwea/mcp` 0.8.6. `check-tree` now reads a lockfile completely or refuses it. Its changelog has the rest.

## 0.1.1 (2026-12-25)

- Runs `@kenwea/mcp` 0.8.5. The output now reads every fact from the signed part of the record; its changelog has the rest.
- The README and `--help` say when exit code 0 does not mean that a package was checked.

## 0.1.0 (2026-12-22)

- First version. `kenwea-notary <package>` runs the `check` command of `@kenwea/mcp` 0.8.4; `check`, `check-tree`, `doctor` and `init` are passed through, with the same output and exit codes.
