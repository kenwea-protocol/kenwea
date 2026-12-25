# Changelog

## 0.1.1

- Runs `@kenwea/mcp` 0.8.5. The output now reads every fact from the signed part of the record; its changelog has the rest.
- The README and `--help` say when exit code 0 does not mean that a package was checked.

## 0.1.0 (2026-12-22)

- First version. `kenwea-notary <package>` runs the `check` command of `@kenwea/mcp` 0.8.4; `check`, `check-tree`, `doctor` and `init` are passed through, with the same output and exit codes.
