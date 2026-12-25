#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The open coding model watch digest (ledger row 2302; specs/model-watch-digest-row-2302.md): read the
// day's intake, build the dated digest with the shared fits-this-Mac verdict, and write digest.json
// plus digest.md. Local only: no request, no telemetry.
//
//   pnpm exec tsx scripts/model-watch-digest.mts --intake <intake.json> --out <directory> [--live-machine]
//
// --live-machine replaces the intake's recorded machine reading with this Mac's memory and free disk
// now (the daily job would pass it); without it the recorded reading is used, so the digest is
// reproducible from the checked-in intake.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import { homedir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import {
  buildModelWatchDigest,
  modelWatchIntakeSchema,
  renderModelWatchDigestMarkdown,
} from "../packages/shared/src/model-watch-digest.ts";

const args = new Map();
for (let index = 2; index < process.argv.length; index++) {
  const key = process.argv[index];
  if (key === "--live-machine") args.set("live-machine", "true");
  else args.set(key.replace(/^--/u, ""), process.argv[++index]);
}
const intakePath = args.get("intake");
const outDirectory = args.get("out");
if (!intakePath || !outDirectory) {
  console.error("usage: tsx scripts/model-watch-digest.mts --intake <intake.json> --out <directory> [--live-machine]");
  process.exit(2);
}

function sysctl(name, fallback) {
  try {
    return execFileSync("sysctl", ["-n", name], { encoding: "utf8" }).trim() || fallback;
  } catch {
    return fallback;
  }
}

function liveMachine() {
  const stats = statfsSync(homedir());
  return {
    model: sysctl("hw.model", "unknown"),
    chip: sysctl("machdep.cpu.brand_string", "unknown"),
    memoryBytes: totalmem(),
    freeDiskBytes: stats.bavail * stats.bsize,
    readAt: new Date().toISOString(),
  };
}

const intake = JSON.parse(readFileSync(resolve(intakePath), "utf8"));
if (args.has("live-machine")) intake.machine = liveMachine();
const validated = modelWatchIntakeSchema.parse(intake);
const digest = buildModelWatchDigest(validated);
mkdirSync(resolve(outDirectory), { recursive: true });
writeFileSync(join(resolve(outDirectory), "digest.json"), `${JSON.stringify(digest, null, 2)}\n`);
writeFileSync(join(resolve(outDirectory), "digest.md"), renderModelWatchDigestMarkdown(digest));

const GIB = 1024 ** 3;
const sizeText = (bytes) => (bytes < GIB ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${(bytes / GIB).toFixed(1)} GB`);
console.log(`watch ${digest.date}: ${digest.counts.models} model(s), ${digest.counts.runtimes} runtime release(s)`);
console.log(`machine ${digest.machine.model} · ${digest.machine.chip} · ${(digest.machine.memoryBytes / GIB).toFixed(0)} GB · ${(digest.machine.freeDiskBytes / GIB).toFixed(1)} GB free (read ${digest.machine.readAt})`);
for (const entry of digest.entries) {
  console.log(
    `  ${entry.kind.padEnd(7)} ${entry.name.padEnd(40)} ${entry.licence.name.padEnd(26)} ${entry.sizeBytes === undefined ? "size unknown" : sizeText(entry.sizeBytes).padStart(12)}  ${entry.fit.verdict}`,
  );
}
console.log(`wrote ${join(resolve(outDirectory), "digest.json")} and digest.md`);
