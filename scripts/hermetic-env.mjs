#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Hermetic credential environment for real-model tests (row 2257,
// specs/acceptance-pipeline.md): run a command with every ambient provider/cloud credential
// variable removed, matched case-insensitively and by meaning rather than by enumeration —
// an unrecognized credential-shaped name is removed (fail closed), never passed through.
//   node scripts/hermetic-env.mjs -- <command> [args...]   run with the scrubbed env
//   node scripts/hermetic-env.mjs --print                  list names that would be removed
// Removed variable names (never values) are printed to stderr.

import { spawn } from "node:child_process";

/** Variables a run genuinely needs; never removed whatever their name suggests. */
export const NEVER_REMOVE = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "TMPDIR",
  "PWD",
  "OLDPWD",
  "HOSTNAME",
]);

/** Exact names that are credential channels without a credential-shaped segment. */
export const CREDENTIAL_CHANNEL_NAMES = new Set([
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "KUBECONFIG",
  "DOCKER_AUTH_CONFIG",
]);

/** Name segments (split on non-alphanumerics) that mark a variable as credential-shaped. */
const CREDENTIAL_SEGMENTS = new Set([
  "KEY",
  "TOKEN",
  "SECRET",
  "PASSWORD",
  "PASSWD",
  "CREDENTIAL",
  "CREDENTIALS",
  "PRIVATE",
  "DSN",
]);

function nameSegments(name) {
  return name.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
}

/** True when a value is a URL embedding a password: scheme://user:pass@host. */
export function valueEmbedsPassword(value) {
  if (typeof value !== "string") return false;
  return /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i.test(value);
}

/**
 * Whether an environment variable is credential-shaped. Classification is by the class's
 * meaning — arbitrary provider prefixes and spellings (`ACME_LLM_API_KEY`,
 * `foo_access_token`, `ServicePassword` is one segment and is caught by the substring rule
 * below) — so names nobody enumerated still fail closed.
 */
export function isCredentialEnvName(name) {
  const upper = name.toUpperCase();
  if (NEVER_REMOVE.has(upper)) return false;
  if (CREDENTIAL_CHANNEL_NAMES.has(upper)) return true;
  const segments = nameSegments(name);
  if (segments.some((segment) => CREDENTIAL_SEGMENTS.has(segment))) return true;
  // One-segment spellings of the same concepts: APIKEY, *PASSWORD*, *SECRET*.
  return /APIKEY|PASSWORD|PASSWD|SECRET|CREDENTIAL/.test(upper);
}

/** Remove every credential-shaped variable; returns the cleaned env and the removed names. */
export function scrubCredentialEnv(env) {
  const cleaned = {};
  const removed = [];
  for (const [name, value] of Object.entries(env)) {
    if (isCredentialEnvName(name) || (!NEVER_REMOVE.has(name.toUpperCase()) && valueEmbedsPassword(value))) {
      removed.push(name);
    } else {
      cleaned[name] = value;
    }
  }
  removed.sort();
  return { env: cleaned, removed };
}

async function main(argv) {
  const { env, removed } = scrubCredentialEnv(process.env);
  if (argv[0] === "--print") {
    for (const name of removed) console.log(name);
    return 0;
  }
  const separator = argv.indexOf("--");
  const command = separator >= 0 ? argv.slice(separator + 1) : argv;
  if (command.length === 0) {
    console.error("hermetic-env: usage: node scripts/hermetic-env.mjs (--print | -- <command> [args...])");
    return 2;
  }
  console.error(
    removed.length > 0
      ? `hermetic-env: removed ${removed.length} credential variable(s): ${removed.join(", ")}`
      : "hermetic-env: no credential variables present",
  );
  const [file, ...args] = command;
  const child = spawn(file, args, { stdio: "inherit", env });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      if (!child.killed) child.kill(signal);
    });
  }
  const result = await new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  if (result.error) {
    console.error(`hermetic-env: could not start ${file}: ${result.error.message}`);
    return 1;
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
    return 1;
  }
  return result.code ?? 1;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  process.exitCode = await main(process.argv.slice(2));
}
