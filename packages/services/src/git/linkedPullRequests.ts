// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pull requests linked to a task (row 3048, specs/linked-pull-requests.md): a durable per-task list in the
// Host's data folder, read from GitHub on request. Nothing here polls, merges or archives.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  LINKED_PULL_REQUEST_MAX_LINKS,
  groupLinkedPullRequests,
  linkedPullRequestKey,
  linkedPullRequestSchema,
  parsePullRequestReference,
  settleEndedLinks,
  shouldReadLinkedPullRequest,
  type GitHubResult,
  type LinkedPullRequest,
  type LinkedPullRequestRefreshTrigger,
  type LinkedPullRequestsView,
  type PullRequestLink,
} from "@orvlet/shared";
import { z } from "zod";
import { getOrvletDataRootDir } from "../paths.js";
import type { GitHubService } from "./githubService.js";

const recordSchema = z.object({
  version: z.literal(1),
  tasks: z.record(
    z.string(),
    z.object({ links: z.array(linkedPullRequestSchema).max(LINKED_PULL_REQUEST_MAX_LINKS), unlinked: z.array(z.string()).max(200) }),
  ),
});
type Record1 = z.infer<typeof recordSchema>;
type TaskRecord = Record1["tasks"][string];

export interface LinkedPullRequestTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}

export interface LinkedPullRequestService {
  /** The task's links; `detected` are the pull requests its transcript created, added once unless unlinked. */
  listLinkedPullRequests(params: LinkedPullRequestTarget & { detected?: readonly PullRequestLink[] }): Promise<GitHubResult<LinkedPullRequestsView>>;
  /** Links a pull request given as an address, `owner/repo#12` or a number; same host as the project. */
  linkPullRequest(params: LinkedPullRequestTarget & { reference: string }): Promise<GitHubResult<LinkedPullRequestsView>>;
  unlinkPullRequest(params: LinkedPullRequestTarget & { key: string }): Promise<GitHubResult<LinkedPullRequestsView>>;
  refreshLinkedPullRequests(params: LinkedPullRequestTarget & { trigger: LinkedPullRequestRefreshTrigger }): Promise<GitHubResult<LinkedPullRequestsView>>;
}

type Reader = Pick<GitHubService, "readLinkedPullRequest">;

const fail = <T,>(message: string): GitHubResult<T> => ({ ok: false, error: { code: "failed", message } });

export function createLinkedPullRequestService(
  github: Reader,
  options?: { dataRoot?: () => string; now?: () => number },
): LinkedPullRequestService {
  const dataRoot = options?.dataRoot ?? getOrvletDataRootDir;
  const now = options?.now ?? Date.now;
  const fileFor = (target: LinkedPullRequestTarget) => {
    const workspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
    return join(dataRoot(), "linked-pull-requests", "v1", `${createHash("sha256").update(workspaceKey).digest("hex")}.json`);
  };

  async function read(path: string): Promise<Record1> {
    try {
      return recordSchema.parse(JSON.parse(await readFile(path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, tasks: {} };
      throw new Error("Linked pull request data is invalid; the original file was preserved.", { cause: error });
    }
  }

  async function mutate(
    target: LinkedPullRequestTarget,
    change: (task: TaskRecord) => Promise<TaskRecord | { error: string }> | TaskRecord | { error: string },
  ): Promise<GitHubResult<LinkedPullRequestsView>> {
    if (!target.taskId.trim()) return fail("Choose a task first.");
    const path = fileFor(target);
    try {
      return await withFileLock(`${path}.lock`, async () => {
        const record = await read(path);
        const before = record.tasks[target.taskId] ?? { links: [], unlinked: [] };
        const next = await change(structuredClone(before));
        if ("error" in next) return fail(next.error);
        const task = { ...next, links: next.links.slice(0, LINKED_PULL_REQUEST_MAX_LINKS) };
        record.tasks[target.taskId] = task;
        await atomicWritePrivateTextFile(path, `${JSON.stringify(record)}\n`);
        return { ok: true as const, value: { ...groupLinkedPullRequests(task.links), errors: [] } };
      });
    } catch (error) {
      return fail(error instanceof Error ? error.message : "Linked pull requests could not be saved.");
    }
  }

  const fromLink = (link: PullRequestLink, origin: LinkedPullRequest["origin"]): LinkedPullRequest => ({
    host: link.host,
    owner: link.owner,
    repo: link.repo,
    number: link.number,
    url: link.url,
    title: "",
    headRefName: "",
    baseRefName: "",
    state: "open",
    linkedAt: now(),
    origin,
  });

  return {
    listLinkedPullRequests: async (params) =>
      await mutate(params, (task) => {
        for (const link of params.detected ?? []) {
          const key = linkedPullRequestKey(link);
          if (task.unlinked.includes(key) || task.links.some((entry) => linkedPullRequestKey(entry) === key)) continue;
          if (task.links.length < LINKED_PULL_REQUEST_MAX_LINKS) task.links.push(fromLink(link, "detected"));
        }
        return task;
      }),

    linkPullRequest: async (params) => {
      const reference = parsePullRequestReference(params.reference);
      if (!reference) return fail("Use a pull request address, owner/repo#12 or a number.");
      const found = await github.readLinkedPullRequest({
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
        number: reference.number,
        ...(reference.kind === "full" ? { owner: reference.owner, repo: reference.repo, ...(reference.host ? { host: reference.host } : {}) } : {}),
      });
      if (!found.ok) return found;
      const pr = found.value;
      return await mutate(params, (task) => {
        const key = linkedPullRequestKey(pr);
        if (task.links.some((entry) => linkedPullRequestKey(entry) === key)) return { error: `${pr.owner}/${pr.repo}#${pr.number} is already linked.` };
        if (task.links.length >= LINKED_PULL_REQUEST_MAX_LINKS) return { error: `A task links at most ${LINKED_PULL_REQUEST_MAX_LINKS} pull requests.` };
        task.unlinked = task.unlinked.filter((entry) => entry !== key);
        task.links.push({
          host: pr.host,
          owner: pr.owner,
          repo: pr.repo,
          number: pr.number,
          url: pr.url,
          title: pr.title,
          headRefName: pr.headRefName,
          baseRefName: pr.baseRefName,
          state: pr.state,
          ...(pr.state === "open" ? {} : { endedAt: now() }),
          checkedAt: now(),
          linkedAt: now(),
          origin: "manual",
        });
        return task;
      });
    },

    unlinkPullRequest: async (params) =>
      await mutate(params, (task) => {
        if (!task.links.some((entry) => linkedPullRequestKey(entry) === params.key)) return { error: "That pull request is not linked." };
        task.links = task.links.filter((entry) => linkedPullRequestKey(entry) !== params.key);
        // Remembered, so a detected link that was removed does not come back from the transcript.
        if (!task.unlinked.includes(params.key)) task.unlinked.push(params.key);
        return task;
      }),

    refreshLinkedPullRequests: async (params) => {
      const errors: string[] = [];
      const result = await mutate(params, async (task) => {
        const next: LinkedPullRequest[] = [];
        for (const link of task.links) {
          if (!shouldReadLinkedPullRequest(link, params.trigger)) {
            next.push(link);
            continue;
          }
          const read = await github.readLinkedPullRequest({
            workspacePath: params.workspacePath,
            ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
            number: link.number,
            owner: link.owner,
            repo: link.repo,
            host: link.host,
          });
          if (!read.ok) {
            errors.push(`${link.owner}/${link.repo}#${link.number}: ${read.error.message}`);
            next.push(link);
            continue;
          }
          const live = read.value;
          const ended = live.state !== "open";
          next.push({
            ...link,
            title: live.title,
            headRefName: live.headRefName,
            baseRefName: live.baseRefName,
            state: live.state,
            checkedAt: now(),
            ...(ended ? { endedAt: link.state === live.state && link.endedAt ? link.endedAt : now() } : {}),
          });
          if (!ended) delete next.at(-1)!.endedAt;
        }
        task.links = settleEndedLinks(next, now());
        return task;
      });
      return result.ok ? { ok: true, value: { ...result.value, errors } } : result;
    },
  };
}
