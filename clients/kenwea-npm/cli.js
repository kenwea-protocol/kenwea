#!/usr/bin/env node
// kenwea <package>: the kenwea-notary command under a shorter name.

import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const has = (...names) => names.some((n) => args.includes(n));

// kenwea-notary writes its own help and version, so say first whose they are.
if (!args.length || has("-h", "--help")) {
  const note = "kenwea runs kenwea-notary. Below, read kenwea wherever it says kenwea-notary.\n\n";
  (args.length ? process.stdout : process.stderr).write(note);
} else if (has("-v", "--version")) {
  const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  process.stdout.write(`kenwea ${version}, kenwea-notary `);
}

// The exact version pin keeps this file there. It reads process.argv and sets the
// exit code itself, in this process, so stdio and signals are its own.
await import("kenwea-notary/cli.js");
