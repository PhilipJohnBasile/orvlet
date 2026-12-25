// Security scan campaigns (specs/security-gate.md, "Campaigns"; ledger row 1667): one record per
// campaign in `~/.orvlet/cli/security-campaigns/<id>.json`, owned by the runner that holds its lock.
// Repositories are scanned with bounded concurrency; every status change is written atomically
// before the next step, so a quit at any point leaves a record that `resume` continues: finished
// repositories are kept, interrupted and pending ones are scanned again. `retry` rescans only the
// repositories the user names. Clones happen only with --allow-clone and a confirmation.
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

export const SECURITY_CAMPAIGN_VERSION = 1;
export const SECURITY_CAMPAIGN_MAX_REPOSITORIES = 200;
export const SECURITY_CAMPAIGN_MAX_CONCURRENCY = 8;
export const SECURITY_CAMPAIGN_MAX_FINDINGS_PER_REPOSITORY = 200;

const findingSchema = z
  .object({ file: z.string(), line: z.number().int(), severity: z.enum(["high", "medium", "low"]), rule: z.string(), message: z.string(), fingerprint: z.string() })
  .strict();

export const securityCampaignRepositorySchema = z
  .object({
    /** The local path scanned (for a clone: the clone folder). */
    path: z.string().min(1),
    /** The clone URL the user listed, when the repository was cloned. */
    url: z.string().min(1).optional(),
    status: z.enum(["pending", "running", "done", "failed"]),
    attempts: z.number().int().nonnegative(),
    startedAt: z.number().int().optional(),
    finishedAt: z.number().int().optional(),
    counts: z.object({ high: z.number().int(), medium: z.number().int(), low: z.number().int() }).strict().optional(),
    blocking: z.number().int().nonnegative().optional(),
    findings: z.array(findingSchema).max(SECURITY_CAMPAIGN_MAX_FINDINGS_PER_REPOSITORY).optional(),
    findingsTruncated: z.boolean().optional(),
    filesScanned: z.number().int().nonnegative().optional(),
    costUsd: z.number().nonnegative().optional(),
    error: z.string().max(2_000).optional(),
  })
  .strict();
export type SecurityCampaignRepository = z.infer<typeof securityCampaignRepositorySchema>;

export const securityCampaignSchema = z
  .object({
    version: z.literal(SECURITY_CAMPAIGN_VERSION),
    id: z.string().regex(/^[a-z0-9-]{4,64}$/u),
    name: z.string().min(1).max(200),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
    concurrency: z.number().int().min(1).max(SECURITY_CAMPAIGN_MAX_CONCURRENCY),
    /** The `orvlet security scan` arguments every repository is scanned with (no source flags of a path). */
    scanArgs: z.array(z.string().max(500)).max(40),
    repositories: z.array(securityCampaignRepositorySchema).min(1).max(SECURITY_CAMPAIGN_MAX_REPOSITORIES),
  })
  .strict();
export type SecurityCampaign = z.infer<typeof securityCampaignSchema>;

export function securityCampaignsDirectory(env: NodeJS.ProcessEnv): string {
  return join(env.HOME?.trim() || homedir(), ".orvlet", "cli", "security-campaigns");
}

export function newSecurityCampaignId(now: number): string {
  return `${new Date(now).toISOString().slice(0, 10)}-${randomBytes(4).toString("hex")}`;
}

/** A clone URL the campaign may clone (with confirmation); anything else is a local path. */
export function isCloneUrl(entry: string): boolean {
  return /^(?:https?|ssh|git|file):\/\//iu.test(entry) || /^[\w.-]+@[\w.-]+:[\w./~-]+$/u.test(entry);
}

/** Entries of a `--repos-file`: one path or clone URL per line; blank lines and `#` comments skipped. */
export function parseRepositoryList(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

export class SecurityCampaignStore {
  constructor(private readonly directory: string) {}

  path(id: string): string {
    return join(this.directory, `${id}.json`);
  }

  clonesDirectory(id: string): string {
    return join(this.directory, id, "clones");
  }

  async read(id: string): Promise<SecurityCampaign> {
    if (!/^[a-z0-9-]{4,64}$/u.test(id)) throw new Error(`Not a campaign id: ${id}`);
    let text: string;
    try {
      text = await readFile(this.path(id), "utf8");
    } catch {
      throw new Error(`No campaign ${id}. List campaigns with: orvlet security campaign list`);
    }
    const parsed = securityCampaignSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new Error(`The campaign file ${this.path(id)} is not valid.`);
    return parsed.data;
  }

  /** Atomic replace: a quit never leaves a half-written record. */
  async write(campaign: SecurityCampaign): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const valid = securityCampaignSchema.parse(campaign);
    const temporary = `${this.path(campaign.id)}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
    await writeFile(temporary, `${JSON.stringify(valid, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.path(campaign.id));
  }

  async list(): Promise<SecurityCampaign[]> {
    const names = await readdir(this.directory).catch(() => [] as string[]);
    const campaigns: SecurityCampaign[] = [];
    for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
      try {
        campaigns.push(await this.read(name.slice(0, -5)));
      } catch {
        // An unreadable record is listed by `status <id>` with its error; the list skips it.
      }
    }
    return campaigns;
  }

  /**
   * One runner per campaign: an exclusive lock file holding the runner's process id. A lock whose
   * process is gone (the app was quit or killed) is taken over.
   */
  async lock(id: string, pid: number, isAlive: (pid: number) => boolean): Promise<() => Promise<void>> {
    await mkdir(this.directory, { recursive: true });
    const lockPath = `${this.path(id)}.lock`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(lockPath, "wx");
        await handle.writeFile(String(pid));
        await handle.close();
        return async () => {
          await rm(lockPath, { force: true });
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const holder = Number((await readFile(lockPath, "utf8").catch(() => "")).trim());
        if (Number.isInteger(holder) && holder > 0 && holder !== pid && isAlive(holder)) {
          throw new Error(`Campaign ${id} is already running (process ${holder}).`);
        }
        await rm(lockPath, { force: true });
      }
    }
    throw new Error(`Campaign ${id} could not be locked.`);
  }
}

export interface RepositoryScanOutcome {
  exitCode: number;
  counts: { high: number; medium: number; low: number };
  blocking: number;
  findings: Array<z.infer<typeof findingSchema>>;
  filesScanned: number;
  costUsd?: number;
  error?: string;
}

export interface CampaignRunInput {
  store: SecurityCampaignStore;
  campaign: SecurityCampaign;
  /** Scans one repository; throws for an error that is not a scan result. */
  scan: (repository: SecurityCampaignRepository) => Promise<RepositoryScanOutcome>;
  /** Clones a listed URL into its campaign folder (only called for confirmed campaigns). */
  clone?: (url: string, target: string) => Promise<void>;
  now?: () => number;
  onProgress?: (repository: SecurityCampaignRepository) => void;
  signal?: AbortSignal;
}

/**
 * Runs every repository that is `pending` (or `running` from an interrupted run) with bounded
 * concurrency. The record is the single source of truth and is written after every change; the
 * in-memory copy is replaced only through `update`, in order.
 */
export async function runSecurityCampaign(input: CampaignRunInput): Promise<SecurityCampaign> {
  const now = input.now ?? Date.now;
  let campaign = input.campaign;
  let writes = Promise.resolve();
  const update = (index: number, patch: Partial<SecurityCampaignRepository>, drop: Array<keyof SecurityCampaignRepository> = []) => {
    const repository = { ...campaign.repositories[index]!, ...patch };
    for (const key of drop) delete repository[key];
    const repositories = campaign.repositories.map((entry, position) => (position === index ? repository : entry));
    campaign = { ...campaign, updatedAt: now(), repositories };
    const snapshot = campaign;
    writes = writes.then(() => input.store.write(snapshot));
    input.onProgress?.(repository);
    return writes;
  };
  const queue = campaign.repositories.flatMap((repository, index) => (repository.status === "pending" || repository.status === "running" ? [index] : []));
  let next = 0;
  const worker = async () => {
    while (next < queue.length && !input.signal?.aborted) {
      const index = queue[next]!;
      next += 1;
      const repository = campaign.repositories[index]!;
      await update(index, { status: "running", startedAt: now(), attempts: repository.attempts + 1 }, ["finishedAt", "error"]);
      try {
        if (repository.url && input.clone) {
          const exists = await stat(repository.path).then(() => true, () => false);
          if (!exists) await input.clone(repository.url, repository.path);
        }
        const outcome = await input.scan(campaign.repositories[index]!);
        const findings = outcome.findings.slice(0, SECURITY_CAMPAIGN_MAX_FINDINGS_PER_REPOSITORY);
        await update(index, {
          status: outcome.error ? "failed" : "done",
          finishedAt: now(),
          counts: outcome.counts,
          blocking: outcome.blocking,
          findings,
          findingsTruncated: outcome.findings.length > findings.length,
          filesScanned: outcome.filesScanned,
          ...(outcome.costUsd === undefined ? {} : { costUsd: outcome.costUsd }),
          ...(outcome.error ? { error: outcome.error.slice(0, 2_000) } : {}),
        });
      } catch (error) {
        await update(index, { status: "failed", finishedAt: now(), error: (error instanceof Error ? error.message : String(error)).slice(0, 2_000) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(campaign.concurrency, Math.max(1, queue.length)) }, worker));
  await writes;
  return campaign;
}

/** Marks the named repositories (by path or URL) pending so the next run rescans only them. */
export function markForRetry(campaign: SecurityCampaign, names: readonly string[], cwd: string): { campaign: SecurityCampaign; matched: number } {
  const wanted = new Set(names.map((name) => (isCloneUrl(name) ? name : resolve(cwd, name))));
  let matched = 0;
  const repositories = campaign.repositories.map((repository) => {
    if (!wanted.has(repository.path) && !(repository.url && wanted.has(repository.url))) return repository;
    matched += 1;
    return { ...repository, status: "pending" as const };
  });
  return { campaign: { ...campaign, repositories }, matched };
}

export function newCampaignRepositories(entries: readonly string[], cwd: string, clonesDirectory: string): SecurityCampaignRepository[] {
  const seen = new Set<string>();
  const repositories: SecurityCampaignRepository[] = [];
  for (const entry of entries) {
    if (isCloneUrl(entry)) {
      const name = basename(entry.replace(/\.git$/u, "").replace(/[:/]+$/u, "")).replace(/[^\w.-]/gu, "_") || "repository";
      let path = join(clonesDirectory, name);
      for (let suffix = 2; seen.has(path); suffix += 1) path = join(clonesDirectory, `${name}-${suffix}`);
      seen.add(path);
      repositories.push({ path, url: entry, status: "pending", attempts: 0 });
      continue;
    }
    const path = isAbsolute(entry) ? entry : resolve(cwd, entry);
    if (seen.has(path)) continue;
    seen.add(path);
    repositories.push({ path, status: "pending", attempts: 0 });
  }
  return repositories;
}

export function formatCampaignSummary(campaign: SecurityCampaign): string {
  const lines = [`Campaign ${campaign.id} (${campaign.name}): ${campaign.repositories.length} repositories`];
  for (const repository of campaign.repositories) {
    const counts = repository.counts ? `${repository.counts.high} high, ${repository.counts.medium} medium, ${repository.counts.low} low` : "";
    const cost = repository.costUsd === undefined ? "" : ` · $${repository.costUsd.toFixed(4)}`;
    lines.push(
      `  [${repository.status}] ${repository.url ?? repository.path}${counts ? ` — ${counts}` : ""}${repository.blocking ? ` (${repository.blocking} blocking)` : ""}${cost}${repository.error ? ` — ${repository.error}` : ""}`,
    );
    for (const finding of (repository.findings ?? []).slice(0, 5)) lines.push(`      ${finding.file}:${finding.line} [${finding.severity}] ${finding.rule}`);
    if ((repository.findings?.length ?? 0) > 5 || repository.findingsTruncated) lines.push("      …");
  }
  const remaining = campaign.repositories.filter((repository) => repository.status === "pending" || repository.status === "running").length;
  if (remaining > 0) lines.push(`${remaining} not finished: orvlet security campaign resume ${campaign.id}`);
  return `${lines.join("\n")}\n`;
}
