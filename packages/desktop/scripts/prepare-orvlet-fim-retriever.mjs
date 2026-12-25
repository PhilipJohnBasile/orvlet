// SPDX-License-Identifier: Apache-2.0
// Builds the pure-CPU Tier 1 inline FIM Rust static library (`liborvlet_fim_retriever.a`)
// linked into OrvletEngine via `COrvletFIMRetriever` (specs/tier1-fim-rust-retrieval.md).
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../../../scripts/spawn-command.mjs";

// Cargo uses a unit separator for encoded flags, so paths may include spaces.
export function retrieverRustFlags(environment, packageDir, home = homedir()) {
  const separator = String.fromCharCode(31);
  const existing = environment.CARGO_ENCODED_RUSTFLAGS !== undefined
    ? environment.CARGO_ENCODED_RUSTFLAGS.split(separator)
    : (environment.RUSTFLAGS ?? "").split(" ");
  return [
    ...existing.filter(Boolean),
    `--remap-path-prefix=${home}=.`,
    `--remap-path-prefix=${packageDir}=orvlet-engine`,
  ].join(separator);
}

export function prepareOrvletFIMRetriever({
  packageDir,
  cargo = "cargo",
  log = console.log,
  environment = process.env,
}) {
  const crateDir = join(packageDir, "rust", "orvlet-fim-retriever");
  const libPath = join(crateDir, "target", "release", "liborvlet_fim_retriever.a");
  const jobs = environment.CARGO_BUILD_JOBS || "2";
  const env = {
    ...environment,
    CARGO_BUILD_JOBS: jobs,
    CARGO_ENCODED_RUSTFLAGS: retrieverRustFlags(environment, packageDir),
  };
  runCommand(cargo, ["build", "--release", "--lib", "--jobs", jobs], { cwd: crateDir, env });
  if (!existsSync(libPath)) {
    throw new Error(`orvlet-fim-retriever build did not produce ${libPath}`);
  }
  log(`prepared static liborvlet_fim_retriever.a (CARGO_BUILD_JOBS=${jobs})`);
  return libPath;
}
