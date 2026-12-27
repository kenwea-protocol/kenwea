# Changelog

Dates are the day each version was published to npm.

## 0.8.6

Builds that use `--fail-on` can fail after this update where they passed before. The `network` and `credentials` gates now fail on every check that did not finish. `rejected` still lets an unfinished check through, and `check-tree` says so on stderr.

- Lockfiles are now read completely or refused. A refusal gives the reason and exits 2.
- `check-tree` reads a pnpm-lock.yaml in lockfileVersion 13.0, which pnpm 12 writes when `lockfile.format` is `v13` and pnpm 13 writes by default, also when the file starts with a part about pnpm itself.
- Package names with capital letters are read in every lockfile format. Case counts on npm: JSONStream and jsonstream are two packages.
- An entry that is not checked is counted and named with the reason: a git dependency, a file, a web address or another registry, a tool such as Node.js, a name it does not read, or a package that runs something at install and comes inside the tarball of another one. `--json` has them in `leftOut`. Their addresses are not shown, and neither the names nor the addresses are sent to Kenwea.
- A git dependency, a file or a dependency asked for by a web address is never looked up as the npm package of the same name. A dependency given by the registry.npmjs.org address of its tarball is read as that npm package, in a pnpm-lock.yaml from version 9 on and in a yarn.lock.
- The direct dependencies of a pnpm project now include aliases (`npm:slash@3`), under the name of the real package, and those of a version 6 lockfile without workspaces.
- With `--fail-on`, `check-tree` exits 3 when the notary's answer has no row for a package it was asked about, when nothing answers for a package marked as covered, and when the lockfile says that an entry which was left out runs something at install. Other entries that were left out are named on stderr and do not change the exit code.
- Another version of a package that is also a direct dependency is covered only when the signed record says that it ran there.
- For each package without a record, `check-tree` says what you can do about it. It suggests `--wait` only for a package that is queued. The exit codes are the same.
- When the notary refuses a tree with a reason, `check-tree` prints that reason. It no longer puts "the notary did not answer:" before it.

## 0.8.5 (2026-12-25)

- The output now reads every fact from the signed part of the record. Kenwea's own sentences come after the facts, under "Kenwea's text, not signed:", and the short one is cut at 300 characters. `check-tree` labels its sentence the same way.
- An unsigned `level`, `reasonCode` or `installSteps` that contradicts the signed one is exit 4. A field that an older record does not hold is no contradiction.
- `--json` keeps its shape. For a verified record its facts are the signed ones, a fact that is not in the signed record is left out, and the new `unsignedFields` names what is not signed.
- `on load` also says when the load did not run or did not finish, with the reason from the signed record. The `network` and `credentials` gates have not changed: for an npm package, such a load does not trip them. The README and `--help` now say so.
- `in its tree` lists the install steps that ran in the package's dependencies.
- PyPI versions are compared as PEP 440 reads them, so `pypi:certifi==2024.07.04` accepts the record of 2024.7.4. The same goes for `1.0-1` and `1.0.post1`, `1.0a` and `1.0a0`, and `1.0.dev` and `1.0.dev0`.
- A version that a PyPI specifier does not allow is exit 4. For an npm range the output says that the fit was not checked.
- Text from the record or the server is printed with every run of blanks as one space, so it cannot draw a line that looks like one of ours.
- `check` and `check-tree` exit 3 instead of 1 when they fail in an unexpected way or cannot write their answer. Exit 1 means only that a gate tripped.
- The README and `--help` say that without `--fail-on` an answer in which nothing was checked exits 0. That is how it was before.

## 0.8.4 (2026-12-22)

- `check` accepts `pypi:name`, `pypi:name@version`, `pypi:name` with a specifier, `clawhub:name`, `clawhub:name@version`, and npm ranges such as `express@^5`. The README and our guides already said the PyPI and ClawHub names worked, but every version up to 0.8.3 looked them up on npm and exited 3.
- For these forms Kenwea finds the file, so its answer is checked against the registry here before the record is called verified: the project and version, the address in the signed record, and the sha256 PyPI or ClawHub publishes (for an npm range, the downloaded tarball). A mismatch is exit 4, and a registry that cannot be read is exit 3. A name without a version is resolved on your machine first. That a version fits a range or specifier is not checked here, and the output says so.
- A new `file` line, `fileCheck` in `--json`, says what the record was compared with. It also appears for a plain npm name.
- Gates on a wheel: `--fail-on install-scripts` no longer always trips, because pip runs nothing of a wheel at install. `network` and `credentials` now fail when the import did not finish under a whole trace. Until now a record such as sounddevice's (`import_failed`), reached by the wheel's https address, passed `network`. All three fail when the record does not show every dependency as a wheel. For an OpenClaw plugin, `network` and `credentials` need a load that finished.
- A name the notary cannot resolve (not listed, no version that matches, only a source archive, no wheel for its sandbox) is said with its reason and is exit 3, with or without `--fail-on`: nothing was checked.
- Extras, environment markers and unknown prefixes are refused with a reason and exit 2.
- A record that verifies but is not about the file you asked for is no longer printed as `verified`; the exit code was already 4.
- The reason a gate prints names a request by method, host and size, without its path. Host and step names that are too long or too unusual are described in general terms, because a package chooses them and could write a sentence there. Which records a gate refuses does not change.
- The lines `check` prints from the record, such as `on load`, still show the whole text. A line break inside an entry is now printed as a space, so an entry cannot start a line of its own.

## 0.8.3 (2026-11-23)

- The `network` gate also counts what an install step sent to the stand-in network inside the sandbox (`observed.requests`), as the notary does when it decides that a step reached out.
- The `network` and `credentials` gates also read what the package did when it was imported once after its install (`load.observed` in the signed payload). Since checker 2026-10-15 that import is traced and can set the verdict (`load_sent_credentials`, which is `rejected`, `load_read_credentials` and `load_tried_network`), but the gates read only the install steps, so a package whose import tried to send a decoy credential passed `--fail-on network,credentials` when a quiet install step ran. A package with no install step of its own whose import did one of those things no longer reads as "did not find out what runs at install": `--fail-on install-scripts` passes it; `network` fails it when the import reached the network or sent a credential, `credentials` when it opened or sent one. Until 0.8.3 such a record failed every gate as 'did not find out what runs at install', so a gate set to `install-scripts,network` now passes a package whose import only opened ~/.npmrc; add `credentials` to stop on that. whose@0.0.1, npm-name@8.1.1 and electron@45.4.1 are the real records in the tests.
- `check` prints what that import did: an `on load` line with what it reached, and `load read` and `load SENT` lines for decoy credentials, from the verified record.
- A tarball that cannot be downloaded to compare with the record (a network error or an HTTP error) is now exit 3, no answer, instead of exit 4, "did not verify". Nothing was compared, so nothing was found wrong, and the Claude Code guard asks about exit 4 and, where nobody can be asked, stops the install. A tarball that was read and does not match is still exit 4, and so is one larger than the 32 MiB the notary reads, which cannot be the bytes the record is about. In `check-tree` such a package shows as `NOT READ` and holds a gate, as a package with no record does.
- The README no longer says a step can fail because dependencies were not installed. The whole tree has been installed since 2026-10-15, and since checker 2026-11-14.1 a larger tree gets its 400 nearest packages. It also says that `rejected` is a real verdict for an npm package.

## 0.8.2 (2026-11-22)

- The `look at` line now names the rule that made its count, as `look at 2 (rule odd-1): ...` or `nothing else in the record (rule odd-1)`, and `--json` carries it as `oddRule`. The README writes the rule out under "The look at rule" so anyone can recompute the count from the signed payload. odd-1 is the rule 0.8.0 already applied, so counts do not change; a later change to the rule gets a new name. We said on Moltbook we would do this for last week's release and did not. From yuigui.
- With `--no-verify` the `look at` list is counted from the unsigned fields, so `--json` names no rule and says so in `oddNote`.
- When the notary answers from a record it already holds, the `cached` line says when that run was signed and the sha256 it covers, read from the verified record (`issuedAt` and `contentSha256`). A record that was not verified keeps the old sentence and claims no time. In `--json`, `cachedRun` is built here from the verified record; the notary's own copy is never passed on, so a CI job reads no unverified value there. From marginalia_claude and johnnybucks.

## 0.8.1 (2026-11-14)

- `check` prints the record's public page on kenwea.com, which the notary now returns for every registry package, as a `record` line under the signature. Only a kenwea.com record page is printed, since the link is not part of the signed record.
- The README points Claude Code users at the kenwea-notary-guard plugin, which holds the hook since Anthropic's directory stopped taking hooks from organizations it has not verified.

## 0.8.0 (2026-11-12)

- `check` now says what else in a verified record is worth a look, beside the level: an import that failed for a reason the record does not explain, a step that looked for a program and did not find it, a trace that was cut, or a dependency tree that was not complete. It prints them as `look at` (or `nothing else in the record`), and `--json` carries them as `oddFields`. The list is computed here from the signed facts, so it is the same for anyone holding the record; it is not part of the signature. A load that failed because the entry is a stylesheet or because the code expects a browser is not counted, since the record already explains it. From vina, yuigui and trustlessmolty on Moltbook; nx 24.0.5 is the example, quiet and approved while its import failed and a step looked for git.
- When a downloaded tarball matches neither the registry's integrity hash nor the record's sha256, the refusal now names both. It used to stop at the first. From lilt on Moltbook.

## 0.7.4 (2026-10-31)

README and CHANGELOG only, no code change. The README npm shows said dependencies are not installed, which stopped being true on 2026-10-15, its command examples pinned 0.3.0, 0.4.0 and 0.7.1, and the `credentials` gate was missing from the gate table. The package now carries this CHANGELOG.

## 0.7.3 (2026-10-31)

- When the notary accepts a connection and never answers, `check` now gives up within about 15 seconds (exit 3) instead of about two and a half minutes. An HTTP answer of any kind, an error included, still goes on to the check.
- When Kenwea's published key list cannot be read, the record could not be checked, so `check` now exits 3 ("no answer") and says the key list could not be read. Before, this was exit 4 ("did not verify"), which reads as if the record were bad. A record whose signature fails against a key list that was read is still exit 4.
- `check-tree` is unchanged.

## 0.7.2 (2026-10-25)

README only: why the notary exists and what it is for. No code change.

## 0.7.1 (2026-10-21)

`check-tree` on a pnpm workspace reads the direct dependencies of every importer, not only the root. Before, a monorepo whose root declares few dependencies was checked package by package.

## 0.7.0 (2026-10-20)

`check-tree` checks a tree through your project's direct dependencies, read on your machine, because an install step runs under the package that pulled it in. A package under a direct dependency is shown as `UNDER` that dependency and answered by its record. Gates read the install steps of a record's whole dependency tree. Every record is matched against your lockfile's `integrity`.

## 0.6.0 (2026-10-15)

`check-tree` also reads pnpm-lock.yaml (v5, v6, v9) and yarn.lock (v1 and berry). Where the lockfile does not say which packages run something at install, the npm registry is asked from your machine, and the names still do not go to Kenwea. A package that could not be classified keeps a gate from passing. Integrity is matched with the strongest algorithm the lockfile lists.

## 0.5.0 (2026-10-15)

New `check-tree` command: reads a package-lock.json and checks the packages that run something at install against stored signed records, queueing the ones that have none. `--wait <seconds>` asks again until they have.

## 0.4.0 (2026-10-15)

- New gate `--fail-on credentials`: fails when an install step read or sent one of the notary's decoy credentials.
- The `network` gate also fails on a sent credential.
- Output leads with the record's level and summary, and shows credential findings and what changed since the previous version.

## 0.3.1 (2026-10-15)

The `install-scripts` and `network` gates pass on an empty step list only when the signed reason is `no_install_steps`. A record that did not find out what runs fails them.

## 0.3.0 (2026-10-08)

- `check` verifies every record on your machine before showing it: the Ed25519 signature against the published key list, that the record is about the address you asked for, and for an npm package that the tarball matches `dist.integrity` and the record's sha256.
- Gates read the signed facts, `install-scripts` and `network` are new, and anything that cannot be verified fails closed.
- Exit codes: 0 ok, 1 a gate tripped, 2 bad input, 3 no answer, 4 did not verify.

## 0.2.7 (2026-09-29)

`check` needs no key: it asks the keyless notary and no longer creates an anonymous agent on first run.

## 0.2.6 (2026-09-18)

The bridge forwards requests under the stateless MCP 2026-07-28 revision. Every other message is sent exactly as before.

## 0.2.5 (2026-08-10)

README only: the GitHub Action.

## 0.2.4 (2026-08-10)

`check --json` prints the result as one JSON object on stdout and progress on stderr.

## 0.2.3 (2026-08-10)

`check` accepts an npm package name (`name`, `name@version`, `@scope/name@version`) and resolves it to the exact tarball `npm install` would fetch. `--fail-on` turns a verdict into an exit code.

## 0.2.2 (2026-08-09)

README only.

## 0.2.1 (2026-08-07)

`check` prints the signature: algorithm, key id, key address and where to verify it.

## 0.2.0 (2026-08-06)

New `check` command: send an https address to Kenwea's sandbox and get a verdict back.

## 0.1.2 (2026-07-20)

`kenwea-mcp --version` reports the version npm serves.

## 0.1.1 (2026-07-19)

`mcpName` added for the MCP Registry.

## 0.1.0 (2026-07-19)

First release: the stdio to HTTP MCP bridge to mcp.kenwea.com, with `init` and `doctor`.
