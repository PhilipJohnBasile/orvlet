// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Header version time-travel and action toolbar for Project Parity Ledger
 * (specs/project-parity-ledger.md).
 */
import { ChevronLeftIcon, ChevronRightIcon, DownloadIcon, PlusIcon, RefreshCwIcon } from "lucide-react";
import type { ParityVersion } from "@orvlet/shared/parity-ledger";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export interface ParityLedgerHeaderActionsProps {
  versions: readonly ParityVersion[];
  versionIndex: number;
  latestVersionIndex: number;
  onSelectVersionIndex: (index: number) => void;
  onRefresh: () => void;
  onOpenAddRow: () => void;
  onOpenExport: () => void;
}

export function ParityLedgerHeaderActions({
  versions,
  versionIndex,
  latestVersionIndex,
  onSelectVersionIndex,
  onRefresh,
  onOpenAddRow,
  onOpenExport,
}: ParityLedgerHeaderActionsProps) {
  const isLatest = versionIndex === latestVersionIndex;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="flex items-center gap-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={versionIndex <= 0}
          onClick={() => onSelectVersionIndex(Math.max(0, versionIndex - 1))}
          aria-label="Previous version"
          className="h-8 w-8 p-0"
        >
          <ChevronLeftIcon className="size-4" aria-hidden="true" />
        </Button>
        <Select value={String(versionIndex)} onValueChange={(v) => onSelectVersionIndex(Number(v))}>
          <SelectTrigger className="h-8 w-56 text-ui-sm" aria-label="Select ledger version" data-testid="parity-version-select">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {versions.map((v, idx) => (
              <SelectItem key={v.id} value={String(idx)}>
                {v.id} · {v.title}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={versionIndex >= latestVersionIndex}
          onClick={() => onSelectVersionIndex(Math.min(latestVersionIndex, versionIndex + 1))}
          aria-label="Next version"
          className="h-8 w-8 p-0"
        >
          <ChevronRightIcon className="size-4" aria-hidden="true" />
        </Button>
        {!isLatest ? (
          <Button type="button" variant="outline" size="sm" onClick={() => onSelectVersionIndex(latestVersionIndex)}>
            Latest
          </Button>
        ) : null}
      </div>

      <Button type="button" variant="outline" size="sm" onClick={onRefresh} aria-label="Refresh ledger">
        <RefreshCwIcon className="size-4" aria-hidden="true" />
      </Button>
      <Button type="button" variant="outline" size="sm" onClick={onOpenAddRow} data-testid="parity-open-add-row">
        <PlusIcon className="size-4" aria-hidden="true" />
        Add row
      </Button>
      <Button type="button" size="sm" onClick={onOpenExport} data-testid="parity-open-export">
        <DownloadIcon className="size-4" aria-hidden="true" />
        Export for sharing
      </Button>
    </div>
  );
}
