// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The label of a context-compaction marker while an automatic attempt waits to run again
// (specs/compaction-retry-indicator.md, ledger row 2177): it names what is retrying and counts down.
import { memo, useEffect, useState } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/** Whole seconds left until `retryAt`, never below zero. */
export function retryCountdownSeconds(retryAt: number | undefined, now: number): number | null {
  if (retryAt === undefined) return null;
  return Math.max(0, Math.ceil((retryAt - now) / 1000));
}

function CompactRetryLabelImpl({ attempt, maxAttempts, retryAt }: { attempt: number; maxAttempts: number; retryAt?: number }) {
  const { intl } = useOrvletIntl();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (retryAt === undefined) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [retryAt]);
  const seconds = retryCountdownSeconds(retryAt, now);
  return (
    <span data-testid="compact-retry-indicator">
      {intl.formatMessage({ id: "chat.contextCompaction.retryingSummarization" }, { attempt, maxAttempts })}
      {seconds !== null && seconds > 0 ? ` · ${intl.formatMessage({ id: "chat.contextCompaction.retryIn" }, { seconds })}` : ""}
    </span>
  );
}

export const CompactRetryLabel = memo(CompactRetryLabelImpl);
