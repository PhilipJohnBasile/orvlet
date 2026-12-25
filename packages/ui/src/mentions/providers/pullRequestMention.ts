// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3140: the pull requests listed under `#` in the composer. Pure ranking and chip building; the hook
// below reads the project's pull requests with the user's own GitHub sign-in (gh or token), nothing else.
import { useEffect, useMemo, useState } from "react";
import type { GitHubPullRequest } from "@orvlet/shared";
import type { MentionCategoryResult, MentionItem } from "@/mentions/mentionTypes.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";

const MAX_LISTED = 30;

export function buildPullRequestMentionItem(pr: GitHubPullRequest, linked: boolean): MentionItem {
  const label = `#${pr.number} ${pr.title}`.slice(0, 120);
  const safeLabel = label.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
  const state = pr.state === "open" ? (pr.isDraft ? "draft" : "open") : pr.state;
  return {
    id: `pull-request:${pr.number}`,
    category: "context",
    label,
    description: `${linked ? "Linked to this task · " : ""}${state}${pr.author ? ` · ${pr.author}` : ""} · ${pr.headRefName}`,
    value: String(pr.number),
    markdown: `[${safeLabel}](${pr.url})`,
    keywords: [String(pr.number), pr.title, pr.headRefName, ...(pr.author ? [pr.author] : [])],
  };
}

/**
 * Newest first as given. Pull requests of the task's own branch come first. Digits filter by number
 * prefix; any other text (one word) filters by title, branch or author.
 */
export function rankPullRequests(
  pullRequests: readonly GitHubPullRequest[],
  query: string,
  linkedHeadRef: string | null,
  limit = MAX_LISTED,
): Array<{ pr: GitHubPullRequest; linked: boolean }> {
  const needle = query.trim().toLowerCase();
  const digits = /^\d+$/u.test(needle);
  const matches = pullRequests.filter((pr) => {
    if (!needle) return true;
    if (digits) return String(pr.number).startsWith(needle);
    return [pr.title, pr.headRefName, pr.author ?? ""].some((field) => field.toLowerCase().includes(needle));
  });
  const withLink = matches.map((pr) => ({ pr, linked: linkedHeadRef !== null && pr.headRefName === linkedHeadRef }));
  return [...withLink.filter((entry) => entry.linked), ...withLink.filter((entry) => !entry.linked)].slice(0, limit);
}

export function usePullRequestMentionProvider(
  workspacePath: string,
  workspaceIdentity: string | undefined,
  query: string,
  enabled: boolean,
  labels: { emptyText: string; title: string },
): MentionCategoryResult {
  const { gitService } = useServices();
  const [listed, setListed] = useState<{ key: string; pullRequests: GitHubPullRequest[]; linkedHeadRef: string | null } | null>(null);
  const [resolved, setResolved] = useState<GitHubPullRequest | null>(null);
  const [loading, setLoading] = useState(false);
  const key = `${workspaceIdentity?.trim() || workspacePath}`;
  const request = useMemo(() => ({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }), [workspaceIdentity, workspacePath]);

  useEffect(() => {
    if (!enabled || listed?.key === key) return;
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const [all, current] = await Promise.all([
          gitService.listPullRequests({ ...request, state: "all" }),
          gitService.getPullRequest(request).catch(() => null),
        ]);
        if (cancelled) return;
        if (!all.ok) {
          logger.debug("[mentions] pull requests could not be listed", { code: all.error.code });
          setListed({ key, pullRequests: [], linkedHeadRef: null });
          return;
        }
        const linkedHeadRef = current && current.ok && current.value ? current.value.headRefName : null;
        setListed({ key, pullRequests: all.value, linkedHeadRef });
      } catch (error) {
        logger.debug("[mentions] pull request listing failed", error);
        if (!cancelled) setListed({ key, pullRequests: [], linkedHeadRef: null });
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled, gitService, key, listed?.key, request]);

  // A full number that is not among the newest 100 resolves directly, however old it is.
  const digitsQuery = /^\d{1,7}$/u.test(query.trim()) ? Number(query.trim()) : null;
  const inList = digitsQuery !== null && (listed?.pullRequests ?? []).some((pr) => pr.number === digitsQuery);
  useEffect(() => {
    setResolved(null);
    if (!enabled || digitsQuery === null || inList || listed?.key !== key) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void gitService
        .getPullRequestByNumber({ ...request, number: digitsQuery })
        .then((result) => {
          if (!cancelled && result.ok) setResolved(result.value);
        })
        .catch((error: unknown) => logger.debug("[mentions] pull request lookup failed", error));
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [digitsQuery, enabled, gitService, inList, key, listed?.key, request]);

  const items = useMemo(() => {
    if (!enabled || !listed || listed.key !== key) return [];
    const ranked = rankPullRequests(listed.pullRequests, query, listed.linkedHeadRef);
    if (resolved && !ranked.some((entry) => entry.pr.number === resolved.number)) ranked.unshift({ pr: resolved, linked: false });
    return ranked.map((entry) => buildPullRequestMentionItem(entry.pr, entry.linked));
  }, [enabled, key, listed, query, resolved]);

  return { items, loading: enabled && loading, error: null, emptyText: labels.emptyText, title: labels.title };
}
