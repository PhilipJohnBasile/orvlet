#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The daily fetch for the open coding model watch (ledger row 2302;
// specs/model-watch-digest-row-2302.md). It reads the public Hugging Face model API and the GitHub
// release API once, keeps the new open coding models and runtime releases, and writes the day's
// intake in the digest schema. The only requests are those public GETs and the per-model metadata and
// tree reads for the shortlisted candidates; it sends no telemetry and records nothing else.
//
//   pnpm exec tsx scripts/model-watch-fetch.mts \
//     --out docs/model-coverage/watch-2026-10-30-fetch/intake.json \
//     --state docs/model-coverage/watch-state.json [--date 2026-10-30] [--since-days 7]
//
// Then build the digest:
//   pnpm exec tsx scripts/model-watch-digest.mts --intake <same> --out <same directory>
//
// A day with no new entry writes nothing and exits 0 with "no new entries"; a launchd/cron job calls
// it once a day (specs/model-watch-digest-row-2302.md, "Daily job").

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import { homedir, totalmem } from "node:os";
import { dirname, resolve } from "node:path";
import { modelWatchIntakeSchema } from "../packages/shared/src/model-watch-digest.ts";
import {
  isCodingModel,
  isRecent,
  modelEntry,
  runtimeEntry,
  slug,
  type GitHubRelease,
  type GitHubRepository,
  type HuggingFaceModel,
  type HuggingFaceTreeEntry,
} from "../packages/shared/src/model-watch-fetch.ts";

const USER_AGENT = "orvlet-model-watch/1 (+https://orvlet.local; local digest, no telemetry)";
const args = new Map();
for (let index = 2; index < process.argv.length; index++) {
  const key = process.argv[index];
  if (!key.startsWith("--")) continue;
  args.set(key.replace(/^--/u, ""), process.argv[++index]);
}
const out = args.get("out");
const statePath = args.get("state") ?? "docs/model-coverage/watch-state.json";
if (!out) {
  console.error("usage: tsx scripts/model-watch-fetch.mts --out <intake.json> [--state <seen.json>] [--date YYYY-MM-DD] [--since-days 7]");
  process.exit(2);
}
const sinceDays = Number(args.get("since-days") ?? 7);
const today = args.get("date") ?? new Date().toISOString().slice(0, 10);
const maxModels = Number(args.get("max-models") ?? 6);
const maxRuntimes = Number(args.get("max-runtimes") ?? 2);

function sysctl(name: string, fallback: string): string {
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

async function getJSON<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: { accept: "application/json", "user-agent": USER_AGENT } });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

/** Hugging Face route paths keep the slash between author and repository; encode each segment. */
function modelPath(id: string): string {
  return id.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

async function main() {
  const seen: { seen: Record<string, string> } = existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, "utf8")) : { seen: {} };
  seen.seen ??= {};
  const entries = [];

  const candidates = await getJSON<HuggingFaceModel[]>(
    `https://huggingface.co/api/models?sort=lastModified&direction=-1&limit=100&filter=text-generation&full=true`,
  );
  const shortlist = candidates
    .filter((model) => isCodingModel(model) && isRecent(model.lastModified ?? model.createdAt, sinceDays))
    .filter((model) => !seen.seen[slug(String(model.id).replace("/", "-"))])
    .slice(0, maxModels);
  for (const candidate of shortlist) {
    try {
      const [model, tree] = await Promise.all([
        getJSON<HuggingFaceModel>(`https://huggingface.co/api/models/${modelPath(candidate.id)}`),
        getJSON<HuggingFaceTreeEntry[]>(`https://huggingface.co/api/models/${modelPath(candidate.id)}/tree/main?recursive=true`),
      ]);
      const entry = modelEntry(model, tree, today);
      seen.seen[entry.id] = today;
      entries.push(entry);
    } catch (error) {
      console.error(`[model-watch] ${candidate.id}: ${error instanceof Error ? error.message : error}`);
    }
  }

  for (const repository of [{ owner: "ggml-org", name: "llama.cpp" }, { owner: "ml-explore", name: "mlx" }]
    .slice(0, maxRuntimes)) {
    try {
      const [repo, releases] = await Promise.all([
        getJSON<GitHubRepository>(`https://api.github.com/repos/${repository.owner}/${repository.name}`),
        getJSON<GitHubRelease[]>(`https://api.github.com/repos/${repository.owner}/${repository.name}/releases?per_page=5`),
      ]);
      const release = releases
        .filter((candidate) => !candidate.draft && isRecent(candidate.published_at, sinceDays))
        .find((candidate) => !seen.seen[slug(`${repository.name}-${candidate.tag_name}`)]);
      if (!release) continue;
      const licenceId = repo.license?.spdx_id && repo.license.spdx_id !== "NOASSERTION" ? repo.license.spdx_id : undefined;
      const entry = runtimeEntry(release, repo, licenceId, today);
      seen.seen[entry.id] = today;
      entries.push(entry);
    } catch (error) {
      console.error(`[model-watch] ${repository.name}: ${error instanceof Error ? error.message : error}`);
    }
  }

  if (entries.length === 0) {
    console.log(`watch ${today}: no new entries`);
    return;
  }
  const intake = {
    schema: "orvlet.model-watch-intake/1",
    date: today,
    recordedAt: new Date().toISOString(),
    source: "Public Hugging Face model API (new text-generation repositories matching coding names or tags) and the public GitHub release API (llama.cpp, MLX); fetched once on this run.",
    machine: liveMachine(),
    entries,
  };
  const validated = modelWatchIntakeSchema.parse(intake);
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(resolve(out), `${JSON.stringify(validated, null, 2)}\n`);
  mkdirSync(dirname(resolve(statePath)), { recursive: true });
  writeFileSync(resolve(statePath), `${JSON.stringify(seen, null, 2)}\n`);
  const models = entries.filter((entry) => entry.kind === "model").length;
  console.log(`watch ${today}: ${models} model(s), ${entries.length - models} runtime release(s) -> ${resolve(out)}`);
}

main().catch((error) => {
  console.error(`[model-watch] ${error instanceof Error ? error.stack ?? error.message : error}`);
  process.exit(1);
});
