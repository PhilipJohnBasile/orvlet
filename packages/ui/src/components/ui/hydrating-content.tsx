// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useEffect, useState, type ReactNode } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { Skeleton } from "./skeleton.js";

/** How long a restoring transcript may stall before Retry is offered (specs/loading-skeleton.md). */
export const RESTORE_RETRY_GRACE_MS = 6000;

/** Retry is offered only while hydrating has stalled past the grace window. */
export function shouldOfferRetry(hydrating: boolean, elapsedMs: number, graceMs = RESTORE_RETRY_GRACE_MS): boolean {
  return hydrating && elapsedMs >= graceMs;
}

/**
 * A region that is still hydrating: the content skeleton alone (after its own 300 ms grace), and a
 * Retry button only once the stall window has passed. Never shows a spinner next to Retry.
 */
export function HydratingContent({
  hydrating,
  onRetry,
  children,
  skeleton,
  graceMs = RESTORE_RETRY_GRACE_MS,
}: {
  hydrating: boolean;
  onRetry: () => void;
  children: ReactNode;
  skeleton?: ReactNode;
  graceMs?: number;
}) {
  const { intl } = useOrvletIntl();
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    setStalled(false);
    if (!hydrating) return undefined;
    const timer = setTimeout(() => setStalled(true), graceMs);
    return () => clearTimeout(timer);
  }, [hydrating, graceMs]);
  if (!hydrating) return <>{children}</>;
  return (
    <div className="flex flex-col gap-3 p-4" data-testid="hydrating-content" data-stage={stalled ? "stalled" : "waiting"}>
      {skeleton ?? (
        <>
          <Skeleton className="h-5 w-2/3" />
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-5 w-5/6" />
        </>
      )}
      {stalled ? (
        <button
          type="button"
          className="self-start text-ui-sm text-foreground underline"
          data-testid="hydrating-retry"
          onClick={onRetry}
        >
          {intl.formatMessage({ id: "common.retry" })}
        </button>
      ) : null}
    </div>
  );
}
