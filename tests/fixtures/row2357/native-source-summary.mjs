// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/** Parse only the explicit parent-owned native diagnostics; never derive active state or rounds. */
export function readLookasideNativeSummary(nativeLog) {
  const sourceSummaries = nativeLog.split("\n").filter((line) => line.includes("mtp source:")).map((line) => ({
    verificationRounds: Number(/verificationRounds (\d+)/u.exec(line)?.[1]),
    sources: [...line.matchAll(/(promptLookup|lookaside) proposed (\d+), accepted (\d+), suppliedRounds (\d+), isActive (true|false)/gu)]
      .map((match) => ({ source: match[1], proposed: Number(match[2]), accepted: Number(match[3]), suppliedRounds: Number(match[4]), isActive: match[5] === "true" })),
  }));
  const counters = sourceSummaries.flatMap((summary) => summary.sources);
  const verificationRounds = sourceSummaries.length > 0 && sourceSummaries.every((summary) => Number.isSafeInteger(summary.verificationRounds))
    ? sourceSummaries.reduce((total, summary) => total + summary.verificationRounds, 0) : undefined;
  return { sourceSummaries, counters, verificationRounds,
    disabledWitness: counters.some((counter) => counter.source === "lookaside" && counter.isActive === false) };
}
