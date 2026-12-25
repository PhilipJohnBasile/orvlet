// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Compact Per-Site Always-Allow Web-Fetch Scoping Pill (#3402).
 * Backed directly by @orvlet/shared/workbench/composer-reclaim-and-scoping so wildcard,
 * non-http(s), credentialed, and malformed origins are rejected fail-closed.
 */
import { useState, type FormEvent } from "react";
import {
  createWebFetchPermissionStore,
  grantAlwaysAllowWebFetch,
  revokeWebFetchOrigin,
  type WebFetchPermissionStore,
} from "@orvlet/shared/workbench/composer-reclaim-and-scoping";
import { cn } from "../components/lib/utils.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";

export interface WebFetchOriginScopePillProps {
  readonly store?: WebFetchPermissionStore;
  readonly onStoreChange?: (nextStore: WebFetchPermissionStore) => void;
  readonly candidateUrl?: string;
  readonly grantedBy?: string;
  readonly nowMs?: () => number;
  readonly className?: string;
}

export function WebFetchOriginScopePill({
  store: controlledStore,
  onStoreChange,
  candidateUrl = "",
  grantedBy,
  nowMs = () => Date.now(),
  className,
}: WebFetchOriginScopePillProps) {
  const [uncontrolledStore, setUncontrolledStore] = useState<WebFetchPermissionStore>(() =>
    createWebFetchPermissionStore(),
  );
  const [inputUrl, setInputUrl] = useState<string>(candidateUrl);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const effectiveStore = controlledStore ?? uncontrolledStore;
  const rules = Object.values(effectiveStore.rules).sort((a, b) => a.origin.localeCompare(b.origin));

  const commitStore = (nextStore: WebFetchPermissionStore): void => {
    if (controlledStore === undefined) {
      setUncontrolledStore(nextStore);
    }
    onStoreChange?.(nextStore);
  };

  const handleGrant = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const result = grantAlwaysAllowWebFetch(effectiveStore, inputUrl, nowMs(), grantedBy);
    commitStore(result.store);
    if (!result.ok) {
      setErrorMessage(result.reason);
      setStatusMessage(null);
      return;
    }
    setErrorMessage(null);
    setStatusMessage(`Allowed exact origin ${result.origin}.`);
    setInputUrl("");
  };

  const handleRevoke = (origin: string): void => {
    const result = revokeWebFetchOrigin(effectiveStore, origin, nowMs());
    commitStore(result.store);
    setErrorMessage(null);
    if (result.revoked && result.origin) {
      setStatusMessage(`Revoked Always-Allow for ${result.origin}.`);
    }
  };

  return (
    <div
      role="region"
      aria-label="Per-site web-fetch Always-Allow scope"
      data-testid="web-fetch-scope-pill"
      data-allowed-count={String(rules.length)}
      className={cn(
        "flex flex-col gap-2 rounded-xl border border-card-border bg-card px-3 py-2 text-ui-xs text-foreground",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-ui-sm font-medium text-foreground">Web-fetch site scope</span>
          <Badge variant="outline" data-testid="web-fetch-scope-count" className="font-mono text-ui-xs tabular-nums">
            {rules.length} {rules.length === 1 ? "origin" : "origins"}
          </Badge>
        </div>
        <span className="text-ui-xs text-foreground-subtlest">Exact http/https origins only (no wildcards)</span>
      </div>

      <form onSubmit={handleGrant} className="flex flex-wrap items-center gap-1.5">
        <input
          type="text"
          value={inputUrl}
          onChange={(event) => setInputUrl(event.target.value)}
          placeholder="https://docs.example.com"
          aria-label="Site URL or origin for Always-Allow web fetch"
          data-testid="web-fetch-origin-input"
          className="h-6 min-w-0 flex-1 rounded-md border border-input-border bg-input px-2 font-mono text-ui-xs text-foreground placeholder:text-foreground-subtlest focus:border-input-border-focused focus:bg-input-focused"
        />
        <Button type="submit" size="xs" variant="outline" data-testid="web-fetch-grant-button">
          Always allow site
        </Button>
      </form>

      {rules.length > 0 ? (
        <div
          role="list"
          aria-label="Allowed web-fetch origins"
          data-testid="web-fetch-allowed-list"
          className="flex flex-wrap items-center gap-1.5"
        >
          {rules.map((rule) => (
            <span
              key={rule.origin}
              role="listitem"
              data-testid={`web-fetch-allowed-origin-${rule.origin}`}
              className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-success/40 bg-success/10 px-2.5 py-0.5 font-mono text-ui-xs text-success"
            >
              <span className="truncate">{rule.origin}</span>
              <button
                type="button"
                aria-label={`Revoke Always-Allow for ${rule.origin}`}
                data-testid={`web-fetch-revoke-${rule.origin}`}
                onClick={() => handleRevoke(rule.origin)}
                className="rounded-full px-1 text-ui-xs text-foreground hover:bg-hover"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {errorMessage ? (
        <div
          role="alert"
          aria-live="assertive"
          data-testid="web-fetch-scope-error"
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-1 text-ui-xs font-medium text-destructive"
        >
          {errorMessage}
        </div>
      ) : null}

      {statusMessage ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="web-fetch-scope-feedback"
          className="text-ui-xs text-foreground-subtle"
        >
          {statusMessage}
        </div>
      ) : null}
    </div>
  );
}
