// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Automatic worktree cleanup (row 3053, specs/worktrees.md "Automatic worktree cleanup"). Opt-in. The
// Host runs it at startup, when the setting changes and every hour. A worktree is removed only when it is
// SAFE (clean, its commits held by another ref or by a merged pull request at exactly its head, no live
// task, not shared, not permanent) AND it meets one enabled criterion. Removal goes through the same
// re-checked Remove path as the confirmed cleanup list. Every removal, keep and failure is reported.
import { readFile, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { atomicWritePrivateTextFile } from "@orvlet/shared/node";
import {
  effectiveWorktreeCleanupPolicy,
  type AutomaticWorktreeCleanupSettings,
  type GitWorktreeCleanupListRequest,
  type GitWorktreeCleanupListResult,
  type GitWorktreeMetadata,
  type WorktreeCleanupCriterion,
  type WorktreeCleanupKeep,
  type WorktreeCleanupRemoval,
  type WorktreeCleanupRunReport,
  type WorktreeCleanupTrigger,
} from "@orvlet/shared";
import { getOrvletDataRootDir } from "../paths.js";
import type { GitWorktreeService } from "./worktreeService.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_REPORTS = 20;
const SHARED_REASON = "Another worktree continues from this one.";
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface WorktreeCleanupReportStore {
  load(): Promise<WorktreeCleanupRunReport[]>;
  save(report: WorktreeCleanupRunReport): Promise<void>;
}

export function createWorktreeCleanupReportStore(dataRoot: () => string = getOrvletDataRootDir): WorktreeCleanupReportStore {
  const file = () => join(dataRoot(), "worktree-cleanup", "v1", "reports.json");
  const load = async (): Promise<WorktreeCleanupRunReport[]> => {
    try {
      const parsed: unknown = JSON.parse(await readFile(file(), "utf8"));
      return Array.isArray(parsed) ? (parsed as WorktreeCleanupRunReport[]) : [];
    } catch {
      return [];
    }
  };
  return {
    load,
    save: async (report) => {
      await atomicWritePrivateTextFile(file(), `${JSON.stringify([report, ...(await load())].slice(0, MAX_REPORTS))}\n`);
    },
  };
}

export interface WorktreeAutoCleanupDeps {
  worktrees: Pick<GitWorktreeService, "listManagedWorktrees" | "listCleanupCandidates" | "cleanup">;
  settings(): Promise<AutomaticWorktreeCleanupSettings | undefined>;
  /** Worktree paths with a live task in this Host (running, waiting for the user, or holding a first input). */
  liveWorktreePaths(paths: readonly string[]): Promise<readonly string[]>;
  /** True when the worktree has tasks and every one is settled (archived). */
  tasksSettled(worktreePath: string): Promise<boolean>;
  /** The merged pull request of `branch` into the default branch whose head is `headSha`, or null. */
  mergedPullRequest(project: { workspacePath: string; workspaceIdentity?: string }, branch: string, headSha: string): Promise<{ number: number; base: string } | null>;
  store: WorktreeCleanupReportStore;
  now?: () => Date;
}

export interface WorktreeAutoCleanup {
  run(options: { trigger: WorktreeCleanupTrigger; dryRun?: boolean }): Promise<WorktreeCleanupRunReport>;
  reports(): Promise<WorktreeCleanupRunReport[]>;
}

const realOrResolved = (path: string) => realpath(path).catch(() => resolve(path));

/** The real paths other worktrees continue from. A claim only ever keeps a worktree; it merges nothing. */
async function continuationClaims(entries: readonly GitWorktreeMetadata[]): Promise<string[]> {
  return await Promise.all(entries.flatMap((entry) => (entry.continuedFrom?.workspacePath ? [realOrResolved(entry.continuedFrom.workspacePath)] : [])));
}

const isClaimed = (claims: readonly string[], path: string) => claims.some((claim) => claim === path || claim.startsWith(`${path}${sep}`));

export function createWorktreeAutoCleanup(deps: WorktreeAutoCleanupDeps): WorktreeAutoCleanup {
  const now = deps.now ?? (() => new Date());
  let running: Promise<WorktreeCleanupRunReport> | null = null;

  async function runOnce(trigger: WorktreeCleanupTrigger, dryRun: boolean): Promise<WorktreeCleanupRunReport> {
    const settings = await deps.settings();
    const report: WorktreeCleanupRunReport = { at: now().toISOString(), trigger, dryRun, projects: [], skippedProjects: [] };
    const allManaged = await deps.worktrees.listManagedWorktrees();
    const managed = allManaged.filter((entry) => entry.createdBy === "user" && entry.permanent !== true);
    // Git lists a repository's worktrees whichever project asks, so the metadata decides who owns each one.
    const owners = new Map(await Promise.all(allManaged.map(async (entry) => [await realOrResolved(entry.worktreePath), entry] as const)));
    const byProject = new Map<string, GitWorktreeMetadata[]>();
    for (const entry of allManaged) {
      const key = JSON.stringify([entry.parentProjectIdentity, entry.parentWorkspacePath]);
      byProject.set(key, [...(byProject.get(key) ?? []), entry]);
    }
    const live = new Set(await deps.liveWorktreePaths(managed.map((entry) => entry.worktreePath)).catch(() => managed.map((entry) => entry.worktreePath)));
    // Global: a /worktree child of S has S as its parent project, so its claim is never in the group that owns S.
    const sharedPaths = await continuationClaims(allManaged);
    const reportedUnattributed = new Set<string>();
    for (const entries of byProject.values()) {
      const first = entries[0]!;
      const project = first.parentProjectIdentity;
      const policy = effectiveWorktreeCleanupPolicy(settings, project);
      if (!policy) {
        if (!report.skippedProjects.includes(project)) report.skippedProjects.push(project);
        continue;
      }
      const custom = settings?.projects?.[project]?.mode === "custom";
      const projectReport: WorktreeCleanupRunReport["projects"][number] = { project, mode: custom ? "custom" : "inherit", removed: [], kept: [], failed: [] };
      report.projects.push(projectReport);
      const target = { workspacePath: first.parentWorkspacePath, ...(project !== first.parentWorkspacePath ? { workspaceIdentity: project } : {}) };
      const ownerOf = (path: string) => {
        const owner = owners.get(path);
        return owner?.parentProjectIdentity === project && owner.parentWorkspacePath === first.parentWorkspacePath ? owner : undefined;
      };
      const isEligible = (path: string) => {
        const owner = ownerOf(path);
        return owner !== undefined && owner.createdBy === "user" && owner.permanent !== true && entries.includes(owner);
      };
      const scoped = (result: GitWorktreeCleanupListResult): GitWorktreeCleanupListResult => {
        for (const entry of result.kept) {
          if (!owners.has(entry.path) && !reportedUnattributed.has(entry.path)) {
            projectReport.kept.push(entry);
            reportedUnattributed.add(entry.path);
          }
        }
        for (const entry of result.candidates) {
          if (!owners.has(entry.path) && !reportedUnattributed.has(entry.path)) {
            projectReport.kept.push({ path: entry.path, branch: entry.branch, reason: "The owning managed-worktree metadata could not be established." });
            reportedUnattributed.add(entry.path);
          }
        }
        return {
          candidates: result.candidates.filter((entry) => ownerOf(entry.path)),
          kept: result.kept.filter((entry) => ownerOf(entry.path)),
        };
      };
      const request: GitWorktreeCleanupListRequest = {
        ...target,
        olderThanDays: 1,
        ignoreAge: true,
        protectLocalFiles: policy.protectLocalFiles,
        excludePaths: [...live],
      };
      // A squash or rebase merge leaves the commits on no other ref: a merged pull request into the default
      // branch at exactly the worktree's head proves them safe; nothing else does.
      const verified: NonNullable<GitWorktreeCleanupListRequest["verifiedMerged"]> = [];
      const pullRequests = new Map<string, { number: number; base: string }>();
      let listing: GitWorktreeCleanupListResult;
      try {
        listing = scoped(await deps.worktrees.listCleanupCandidates(request));
        if (policy.criteria.includes("merged-pull-request")) {
          const probes = [
            ...listing.kept.filter((entry) => entry.unmergedHeadSha && entry.branch).map((entry) => ({ path: entry.path, branch: entry.branch!, head: entry.unmergedHeadSha!, unmerged: true })),
            ...listing.candidates.filter((entry) => entry.branch && entry.headSha).map((entry) => ({ path: entry.path, branch: entry.branch!, head: entry.headSha!, unmerged: false })),
          ].filter((probe) => isEligible(probe.path));
          for (const probe of probes) {
            const found = await deps.mergedPullRequest(target, probe.branch, probe.head).catch(() => null);
            if (!found) continue;
            pullRequests.set(probe.path, found);
            if (probe.unmerged) verified.push({ path: probe.path, headSha: probe.head, label: `pull request #${found.number} merged into ${found.base}` });
          }
          if (verified.length > 0) listing = scoped(await deps.worktrees.listCleanupCandidates({ ...request, verifiedMerged: verified }));
        }
      } catch (error) {
        // A parent folder that is gone fails this project only: the others still run and the report is stored.
        const message = `This project could not be checked, so nothing in it was removed: ${errorText(error)}`;
        for (const entry of entries) projectReport.failed.push({ path: entry.worktreePath, branch: entry.branch, message });
        continue;
      }
      const keepOf = (path: string, branch: string | null, reason: string): WorktreeCleanupKeep => ({ path, branch, reason });
      for (const kept of listing.kept) projectReport.kept.push(keepOf(kept.path, kept.branch, kept.reason));
      const toRemove: WorktreeCleanupRemoval[] = [];
      for (const candidate of listing.candidates) {
        if (isClaimed(sharedPaths, candidate.path)) {
          projectReport.kept.push(keepOf(candidate.path, candidate.branch, SHARED_REASON));
          continue;
        }
        if (!isEligible(candidate.path)) {
          projectReport.kept.push(keepOf(candidate.path, candidate.branch, "Automatic cleanup applies only to task worktrees."));
          continue;
        }
        const met: WorktreeCleanupCriterion[] = [];
        const metadata = ownerOf(candidate.path);
        const lastActive = Math.max(Date.parse(candidate.lastOpenedAt ?? "") || 0, Date.parse(candidate.createdAt ?? "") || 0);
        for (const criterion of policy.criteria) {
          if (criterion === "inactive" && lastActive > 0 && now().getTime() - lastActive >= policy.inactiveDays * DAY_MS) met.push(criterion);
          if (criterion === "settled" && (await deps.tasksSettled(candidate.path).catch(() => false))) met.push(criterion);
          if (criterion === "merged-pull-request" && pullRequests.has(candidate.path)) met.push(criterion);
          if (criterion === "no-new-commits" && candidate.commitsAheadOfDefault === 0) met.push(criterion);
        }
        if (met.length === 0) {
          projectReport.kept.push(keepOf(candidate.path, candidate.branch, `It is safe to remove but meets none of: ${policy.criteria.join(", ") || "no criterion is enabled"}.`));
          continue;
        }
        const pr = pullRequests.get(candidate.path);
        toRemove.push({
          path: candidate.path,
          branch: candidate.branch ?? metadata?.branch ?? null,
          criteria: met,
          sizeBytes: candidate.sizeBytes ?? null,
          safeBecause: pr && !candidate.containedIn.startsWith("pull request") ? `${candidate.containedIn}; pull request #${pr.number} merged` : candidate.containedIn,
        });
      }
      if (dryRun) {
        projectReport.removed.push(...toRemove);
        continue;
      }
      // One path per call: a re-check that throws must not lose what was already removed.
      for (const entry of toRemove) {
        try {
          if (isClaimed(await continuationClaims(await deps.worktrees.listManagedWorktrees()), entry.path)) {
            projectReport.kept.push(keepOf(entry.path, entry.branch, SHARED_REASON));
            continue;
          }
          const ownerPaths = [...new Set([ownerOf(entry.path)?.worktreePath ?? entry.path, entry.path])];
          const currentLive = await deps.liveWorktreePaths(ownerPaths).catch(() => null);
          if (currentLive === null || ownerPaths.some((path) => currentLive.includes(path))) {
            projectReport.kept.push(keepOf(entry.path, entry.branch, currentLive === null
              ? "Live task ownership could not be checked."
              : "A live task uses this worktree."));
            continue;
          }
          const reviewed = listing.candidates.find((candidate) => candidate.path === entry.path);
          const result = await deps.worktrees.cleanup({
            ...request,
            excludePaths: [...(request.excludePaths ?? []), ...currentLive],
            ...(verified.length > 0 ? { verifiedMerged: verified } : {}),
            worktreePaths: [entry.path],
            ...(reviewed?.reviewStamp ? { reviewed: [{ path: entry.path, reviewStamp: reviewed.reviewStamp }] } : {}),
          });
          if (result.removed.includes(entry.path)) projectReport.removed.push(entry);
          for (const skipped of result.skipped) projectReport.kept.push(keepOf(skipped.path, entry.branch, skipped.reason));
          for (const failed of result.failed) projectReport.failed.push({ path: failed.path, branch: entry.branch, message: failed.message });
        } catch (error) {
          projectReport.failed.push({ path: entry.path, branch: entry.branch, message: errorText(error) });
        }
      }
    }
    await deps.store.save(report).catch(() => undefined);
    return report;
  }

  return {
    // Overlapping triggers share one run: a change right after startup does not start a second pass.
    run: (options) => {
      if (running) return running;
      running = runOnce(options.trigger, options.dryRun === true).finally(() => {
        running = null;
      });
      return running;
    },
    reports: () => deps.store.load(),
  };
}
