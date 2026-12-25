// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Derived view-model and commutative filter state hook for ParityLedgerView
 * (specs/project-parity-ledger.md).
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  buildComparatorCoverage,
  computeParityCounts,
  computeRowVersionHistory,
  PARITY_STATUSES,
  replayParityRowsAt,
  type ParityDisplayStatus,
  type ParityLedgerSnapshot,
  type ParityPinnedFileCheck,
  type ParitySourceAuditState,
  type ParityStatus,
  type VerifyParitySourceAuditResult,
} from "@orvlet/shared/parity-ledger";
import {
  buildDisplayEntries,
  buildVersionDiffSummary,
  selectActiveSourceAudit,
} from "./parityLedgerUiHelpers.js";

export const ALL_DISPLAY_STATUSES: readonly ParityDisplayStatus[] = [...PARITY_STATUSES, "Needs review"];

export function useParityLedgerViewModel(
  snapshot: ParityLedgerSnapshot | null,
  verification: VerifyParitySourceAuditResult | null,
) {
  const [versionIndex, setVersionIndex] = useState(0);
  const [selectedStatuses, setSelectedStatuses] = useState<Set<ParityDisplayStatus>>(
    () => new Set(ALL_DISPLAY_STATUSES),
  );
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [actOnly, setActOnly] = useState(false);
  const [showMappings, setShowMappings] = useState(false);
  const [autoMappingsForApp, setAutoMappingsForApp] = useState(false);
  const [selectedApp, setSelectedApp] = useState("");
  const [selectedAuditFilter, setSelectedAuditFilter] = useState<ParitySourceAuditState | "scope" | "">("");
  const [inspectedRowId, setInspectedRowId] = useState<number | null>(null);

  const latestVersionIndex = Math.max(0, (snapshot?.versions.length ?? 1) - 1);

  useEffect(() => {
    setVersionIndex(latestVersionIndex);
  }, [latestVersionIndex, snapshot?.workspaceKey, snapshot?.ledgerDir]);

  const safeVersionIndex = Math.max(0, Math.min(versionIndex, latestVersionIndex));
  const currentVersion = snapshot?.versions[safeVersionIndex] ?? null;
  const isLatest = safeVersionIndex === latestVersionIndex;

  const rows = useMemo(() => {
    if (!snapshot) return [];
    return replayParityRowsAt(snapshot.baseRows, snapshot.versions, safeVersionIndex);
  }, [snapshot, safeVersionIndex]);

  const prevRows = useMemo(() => {
    if (!snapshot || safeVersionIndex <= 0) return null;
    return replayParityRowsAt(snapshot.baseRows, snapshot.versions, safeVersionIndex - 1);
  }, [snapshot, safeVersionIndex]);

  const counts = useMemo(() => computeParityCounts(rows), [rows]);
  const prevCounts = useMemo(() => (prevRows ? computeParityCounts(prevRows) : null), [prevRows]);

  const sourceAudit = useMemo(() => {
    if (!snapshot || !currentVersion) {
      return { snapshot: null, byRow: new Map(), sharedBasisCounts: new Map<string, number>() };
    }
    return selectActiveSourceAudit(snapshot.sourceAudits, currentVersion.id);
  }, [currentVersion, snapshot]);

  const coverageBars = useMemo(() => {
    if (!snapshot) return [];
    return buildComparatorCoverage(rows, snapshot.comparators, snapshot.mappings, isLatest, snapshot.meta);
  }, [isLatest, rows, snapshot]);

  const allApps = useMemo(
    () =>
      coverageBars
        .map((b) => ({ value: b.app, label: b.displayName ?? b.app }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [coverageBars],
  );

  const displayEntries = useMemo(() => {
    if (!snapshot) return [];
    return buildDisplayEntries(rows, snapshot.comparators, snapshot.mappings, isLatest, snapshot.meta);
  }, [isLatest, rows, snapshot]);

  const versionDiff = useMemo(() => {
    if (!snapshot) return { added: [], statusMoves: [], revisions: [], evidenceUpdates: [] };
    return buildVersionDiffSummary(snapshot.baseRows, snapshot.versions, safeVersionIndex, snapshot.meta);
  }, [safeVersionIndex, snapshot]);

  const pinnedFileCheckMap = useMemo(() => {
    const map = new Map<string, ParityPinnedFileCheck>();
    for (const file of verification?.files ?? []) map.set(file.path, file);
    return map;
  }, [verification]);

  const inspectedRow = inspectedRowId !== null ? rows[inspectedRowId] ?? null : null;
  const inspectedHistory = useMemo(() => {
    if (!snapshot || inspectedRowId === null) return [];
    return computeRowVersionHistory(snapshot.baseRows, snapshot.versions, inspectedRowId);
  }, [inspectedRowId, snapshot]);

  const activeStatusTile: ParityStatus | "ALL" = useMemo(() => {
    if (selectedStatuses.size === ALL_DISPLAY_STATUSES.length && !onlyChanged && !actOnly) return "ALL";
    if (selectedStatuses.size === 1) {
      const only = [...selectedStatuses][0];
      if (only && only !== "Needs review") return only;
    }
    return "ALL";
  }, [actOnly, onlyChanged, selectedStatuses]);

  const handleSelectStatusTile = useCallback((status: ParityStatus | "ALL") => {
    setActOnly(false);
    setOnlyChanged(false);
    setSelectedStatuses(status === "ALL" ? new Set(ALL_DISPLAY_STATUSES) : new Set([status]));
  }, []);

  const handleToggleStatus = useCallback((status: ParityDisplayStatus) => {
    setActOnly(false);
    setSelectedStatuses((prev) => {
      if (prev.size === ALL_DISPLAY_STATUSES.length) {
        if (status === "Needs review") setShowMappings(true);
        return new Set([status]);
      }
      const next = new Set(prev);
      if (next.has(status)) {
        next.delete(status);
        return next.size === 0 ? new Set(ALL_DISPLAY_STATUSES) : next;
      }
      next.add(status);
      if (status === "Needs review") setShowMappings(true);
      return next;
    });
  }, []);

  const handleToggleActOnly = useCallback(() => {
    setActOnly((prev) => {
      const next = !prev;
      setSelectedStatuses(next ? new Set<ParityDisplayStatus>(["Missing", "Partial"]) : new Set(ALL_DISPLAY_STATUSES));
      return next;
    });
  }, []);

  const handleSelectApp = useCallback(
    (app: string, fromBar?: boolean) => {
      setSelectedApp(app);
      if (app) {
        if (!showMappings) {
          setShowMappings(true);
          setAutoMappingsForApp(true);
        }
        if (fromBar) {
          setSelectedAuditFilter("");
          setActOnly(false);
          setOnlyChanged(false);
          setSelectedStatuses(new Set(ALL_DISPLAY_STATUSES));
        }
      } else if (autoMappingsForApp) {
        setShowMappings(false);
        setAutoMappingsForApp(false);
      }
    },
    [autoMappingsForApp, showMappings],
  );

  const handleResetFilters = useCallback(() => {
    setSelectedStatuses(new Set(ALL_DISPLAY_STATUSES));
    setOnlyChanged(false);
    setActOnly(false);
    setShowMappings(false);
    setAutoMappingsForApp(false);
    setSelectedApp("");
    setSelectedAuditFilter("");
  }, []);

  return {
    latestVersionIndex,
    safeVersionIndex,
    setVersionIndex,
    currentVersion,
    isLatest,
    rows,
    counts,
    prevCounts,
    sourceAudit,
    coverageBars,
    allApps,
    displayEntries,
    versionDiff,
    pinnedFileCheckMap,
    inspectedRowId,
    setInspectedRowId,
    inspectedRow,
    inspectedHistory,
    selectedStatuses,
    activeStatusTile,
    onlyChanged,
    setOnlyChanged,
    actOnly,
    showMappings,
    setShowMappings,
    setAutoMappingsForApp,
    selectedApp,
    selectedAuditFilter,
    setSelectedAuditFilter,
    handleSelectStatusTile,
    handleToggleStatus,
    handleToggleActOnly,
    handleSelectApp,
    handleResetFilters,
  };
}
