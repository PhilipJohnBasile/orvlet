// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The one-line subject of a plan-step commit (specs/auto-commit.md, "Plan steps").
import { CONVENTIONAL_COMMIT_SUBJECT } from "@orvlet/shared";

const TYPE_HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(fix|repair|resolve|correct|patch)\b/iu, "fix"],
  [/^(test|cover|verify)\b/iu, "test"],
  [/^(doc|document|write docs|update docs|readme)/iu, "docs"],
  [/^(refactor|restructure|rename|extract|simplify|clean)/iu, "refactor"],
  [/^(add|implement|create|introduce|build|support)\b/iu, "feat"],
];

/**
 * A one-line subject for a step in the repository's style: Conventional Commits when at least
 * 40% of the recent subjects are, plain sentence style otherwise.
 */
export function stepCommitSubject(title: string, recentSubjects: readonly string[]): string {
  const text = title.replace(/\s+/gu, " ").trim().replace(/[.:;]+$/u, "") || "update";
  const conventional =
    recentSubjects.length > 0 && recentSubjects.filter((subject) => CONVENTIONAL_COMMIT_SUBJECT.test(subject)).length / recentSubjects.length >= 0.4;
  if (!conventional) return (text.charAt(0).toUpperCase() + text.slice(1)).slice(0, 72);
  const type = TYPE_HINTS.find(([pattern]) => pattern.test(text))?.[1] ?? "chore";
  const body = text.charAt(0).toLowerCase() + text.slice(1);
  return `${type}: ${body}`.slice(0, 72);
}

