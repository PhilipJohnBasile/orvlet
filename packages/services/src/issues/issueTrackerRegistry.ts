// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Registry of issue tracker drivers (Git-host and standalone) for the Unified Issues Hub.
import type { IssueTrackerKind } from "@orvlet/shared/unified-issues";
import {
  isStandaloneIssueTracker,
  parseHttpUrl,
  type IssueTrackerDriver,
  type ParsedIssueUrl,
  type StandaloneIssueTrackerDriver,
} from "./issueTrackerTypes.js";

export interface IssueTrackerRegistry {
  get(kind: IssueTrackerKind): IssueTrackerDriver | null;
  readonly kinds: readonly IssueTrackerKind[];
  readonly standalone: readonly StandaloneIssueTrackerDriver[];
  all(): readonly IssueTrackerDriver[];
  /** Attempts to parse an issue URL across registered drivers (or one hinted tracker kind). */
  parseUrl(
    rawUrl: string,
    hintKind?: IssueTrackerKind,
  ): { driver: IssueTrackerDriver; link: ParsedIssueUrl } | null;
}

export function createIssueTrackerRegistry(
  drivers: readonly IssueTrackerDriver[],
): IssueTrackerRegistry {
  const byKind = new Map<IssueTrackerKind, IssueTrackerDriver>();
  for (const driver of drivers) {
    byKind.set(driver.kind, driver);
  }
  const ordered = [...byKind.values()];
  const kinds = ordered.map((driver) => driver.kind);
  const standalone = ordered.filter(isStandaloneIssueTracker);

  return {
    get: (kind) => byKind.get(kind) ?? null,
    kinds,
    standalone,
    all: () => ordered,
    parseUrl(rawUrl, hintKind) {
      const parsed = parseHttpUrl(rawUrl);
      if (!parsed) return null;
      if (hintKind) {
        const driver = byKind.get(hintKind);
        if (!driver) return null;
        const link = driver.parseIssueUrl(parsed);
        return link ? { driver, link } : null;
      }
      // Prefer Git-host / known-host matches before standalone fallback, in deterministic order.
      for (const driver of ordered) {
        if (isStandaloneIssueTracker(driver)) continue;
        const link = driver.parseIssueUrl(parsed);
        if (link) return { driver, link };
      }
      for (const driver of standalone) {
        const link = driver.parseIssueUrl(parsed);
        if (link) return { driver, link };
      }
      return null;
    },
  };
}
