// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// UI verification badge for deterministic PDF/slide page citations (specs/hybrid-document-rag.md, #3278).
import { AlertTriangleIcon, CheckCircle2Icon, XCircleIcon } from "lucide-react";
import {
  formatAnchorLocation,
  type CitationVerificationStatus,
  type VerifiedCitationResult,
} from "@orvlet/shared/knowledge-rag-mcp";
import { Badge } from "@/components/ui/badge.js";
import { cn } from "@/components/lib/utils.js";

function statusPresentation(result: VerifiedCitationResult): {
  label: string;
  variant: "secondary" | "outline" | "destructive";
  toneClass: string;
  Icon: typeof CheckCircle2Icon;
} {
  switch (result.status) {
    case "verified":
      return {
        label: "Verified",
        variant: "secondary",
        toneClass: "text-success",
        Icon: CheckCircle2Icon,
      };
    case "unverified_page_claim":
      return {
        label:
          result.claimedSlideNumber !== undefined
            ? "Unverified slide claim"
            : "Unverified page claim",
        variant: "destructive",
        toneClass: "text-destructive",
        Icon: AlertTriangleIcon,
      };
    case "mismatch":
      return {
        label: "Citation mismatch",
        variant: "outline",
        toneClass: "text-warning",
        Icon: XCircleIcon,
      };
  }
}

export function citationVerificationStatusLabel(
  status: CitationVerificationStatus,
  isSlide = false,
): string {
  if (status === "verified") return "Verified";
  if (status === "unverified_page_claim") {
    return isSlide ? "Unverified slide claim" : "Unverified page claim";
  }
  return "Citation mismatch";
}

export function CitationVerificationBadge({
  result,
  showDetail = false,
  className,
}: {
  result: VerifiedCitationResult;
  showDetail?: boolean;
  className?: string;
}) {
  const { label, variant, toneClass, Icon } = statusPresentation(result);
  const location = result.anchor
    ? formatAnchorLocation(result.anchor)
    : result.claimedSlideNumber !== undefined
      ? `slide ${result.claimedSlideNumber}`
      : result.claimedPageNumber !== undefined
        ? `page ${result.claimedPageNumber}`
        : "";
  const actualHint =
    result.actualSlideNumber !== undefined
      ? `Indexed on slide ${result.actualSlideNumber}`
      : result.actualPageNumber !== undefined
        ? `Indexed on page ${result.actualPageNumber}`
        : null;

  return (
    <span
      className={cn("inline-flex flex-wrap items-center gap-1.5", className)}
      data-testid="citation-verification-badge"
      data-status={result.status}
    >
      <Badge
        variant={variant}
        className={cn("gap-1 text-ui-xs", result.status === "mismatch" && "border-warning/40")}
        title={result.detail}
        aria-label={`${label}${location ? ` (${location})` : ""}: ${result.detail}`}
      >
        <Icon className={cn("size-3 shrink-0", toneClass)} aria-hidden="true" />
        <span>{label}</span>
        {location ? <span className="font-mono text-foreground-subtle">· {location}</span> : null}
      </Badge>
      {showDetail ? (
        <span className="text-ui-xs text-foreground-subtle">
          {result.detail}
          {result.anchor ? (
            <span className="ml-1 font-mono text-foreground-subtlest">
              [{result.anchor.charStart}–{result.anchor.charEnd}]
            </span>
          ) : null}
          {actualHint && !result.detail.includes(actualHint) ? ` (${actualHint})` : null}
        </span>
      ) : null}
    </span>
  );
}

export function CitationVerificationList({
  results,
  className,
}: {
  results: readonly VerifiedCitationResult[];
  className?: string;
}) {
  if (results.length === 0) return null;
  return (
    <ul
      className={cn("space-y-1.5", className)}
      aria-label="Verified page and slide citations"
      data-testid="citation-verification-list"
    >
      {results.map((result, index) => (
        <li
          key={`${result.claimedPath ?? result.matchedPath ?? "doc"}:${result.claimedPageNumber ?? 0}:${result.claimedSlideNumber ?? 0}:${index}`}
          className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border border-border bg-surface px-2.5 py-1.5"
        >
          {result.claimedPath ?? result.matchedPath ? (
            <span className="min-w-0 truncate font-mono text-ui-xs text-foreground">
              {result.claimedPath ?? result.matchedPath}
            </span>
          ) : null}
          <CitationVerificationBadge result={result} showDetail />
        </li>
      ))}
    </ul>
  );
}
