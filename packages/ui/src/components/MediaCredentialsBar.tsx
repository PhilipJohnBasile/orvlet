/**
 * Content Credentials for a previewed image or audio file (specs/media-content-credentials.md).
 * Reading which credentials a file declares happens locally when bytes are already loaded; the
 * cryptographic check runs only when the user presses Verify, entirely on this Mac. Nothing is
 * uploaded, no trust list is consulted, and no result claims authorship or truth.
 */
import { useEffect, useMemo, useState } from "react";
import { ShieldAlertIcon, ShieldCheckIcon, ShieldQuestionIcon } from "lucide-react";
import {
  inspectMediaCredentials,
  verifyMediaCredentials,
  type MediaCredentialReport,
} from "@orvlet/shared/media-credentials";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

type BarState =
  | { phase: "idle"; report?: MediaCredentialReport }
  | { phase: "working"; report?: MediaCredentialReport }
  | { phase: "done"; report: MediaCredentialReport }
  | { phase: "error"; message: string; report?: MediaCredentialReport };

function statusLabel(report: MediaCredentialReport): string {
  if (report.verification === "valid") return "Valid signature";
  if (report.verification === "invalid") return "Invalid";
  if (report.presence === "present" && report.verification === "not-run") return "Present, not verified";
  if (report.presence === "stripped") return "Stripped";
  return "Unknown";
}

function StatusIcon({ report }: { report: MediaCredentialReport }) {
  if (report.verification === "valid") return <ShieldCheckIcon aria-hidden="true" />;
  if (report.verification === "invalid" || report.presence === "stripped") return <ShieldAlertIcon aria-hidden="true" />;
  return <ShieldQuestionIcon aria-hidden="true" />;
}

function Details({ report }: { report: MediaCredentialReport }) {
  const manifest = report.activeManifest;
  const rows: [string, string][] = [];
  if (manifest?.signer) {
    rows.push(["Signed with a certificate for", manifest.signer.subject]);
    rows.push(["Certificate issued by", manifest.signer.issuer]);
    rows.push(["Signature algorithm", manifest.signer.algorithm]);
  }
  if (manifest?.claimGenerator) rows.push(["Made with (declared)", manifest.claimGenerator]);
  if (manifest?.title) rows.push(["Title (declared)", manifest.title]);
  if (manifest?.actions.length) rows.push(["Actions (declared)", manifest.actions.join(", ")]);
  if (manifest?.digitalSourceTypes.length) rows.push(["Digital source type (declared)", manifest.digitalSourceTypes.join(", ")]);
  if (manifest?.ingredients.length) {
    rows.push(["Ingredients", manifest.ingredients.map((ingredient) => ingredient.title ?? ingredient.manifestLabel ?? "untitled").join(", ")]);
  }
  if (report.manifestCount > 1) rows.push(["Manifests in file", String(report.manifestCount)]);
  if (report.declared.digitalSourceType) rows.push(["Unsigned XMP source type", report.declared.digitalSourceType]);
  if (report.declared.provenanceReference) rows.push(["Credentials stored at (not fetched)", report.declared.provenanceReference]);
  rows.push(["File type", report.formatName]);
  return (
    <div className="mt-2 max-h-64 space-y-2 overflow-y-auto" data-testid="media-credentials-details">
      <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-ui-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-foreground-subtle">{label}</dt>
            <dd className="break-all text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
      {report.checks.length ? (
        <ul className="space-y-0.5 text-ui-sm" data-testid="media-credentials-checks">
          {report.checks.map((check) => (
            <li key={check.id} data-outcome={check.outcome} className={check.outcome === "failed" ? "text-destructive" : "text-foreground-subtle"}>
              {check.outcome === "passed" ? "Passed: " : check.outcome === "failed" ? "Failed: " : "Not checked: "}
              {check.detail}
            </li>
          ))}
        </ul>
      ) : null}
      {report.watermarks.map((watermark) => (
        <p key={watermark.name} className="text-ui-sm text-foreground-subtle" data-testid="media-credentials-watermark" data-status={watermark.status}>
          {watermark.name}: not available. {watermark.detail}
        </p>
      ))}
      <ul className="list-disc space-y-0.5 pl-4 text-ui-sm text-foreground-subtle">
        {report.notices.map((notice) => (
          <li key={notice}>{notice}</li>
        ))}
      </ul>
    </div>
  );
}

export interface MediaCredentialsBarProps {
  /** Already-loaded file bytes (images); inspection then runs immediately, without cryptography. */
  bytes?: Uint8Array;
  /** Reads the file when the user asks (audio, whose bytes the player streams). */
  loadBytes?: () => Promise<Uint8Array>;
  /** Narrow layout for gallery cards: the summary moves into the details. */
  compact?: boolean;
}

export function MediaCredentialsBar({ bytes, loadBytes, compact = false }: MediaCredentialsBarProps) {
  const inspected = useMemo(() => (bytes ? inspectMediaCredentials(bytes) : undefined), [bytes]);
  const [state, setState] = useState<BarState>({ phase: "idle", ...(inspected ? { report: inspected } : {}) });
  const [expanded, setExpanded] = useState(false);

  // New bytes (the file changed and was reloaded) drop any earlier verification result.
  useEffect(() => {
    setState({ phase: "idle", ...(inspected ? { report: inspected } : {}) });
  }, [inspected]);

  const verify = async () => {
    setState((previous) => ({ phase: "working", ...(previous.report ? { report: previous.report } : {}) }));
    try {
      const source = bytes ?? (loadBytes ? await loadBytes() : undefined);
      if (!source) throw new Error("The file could not be read.");
      setState({ phase: "done", report: await verifyMediaCredentials(source) });
      setExpanded(true);
    } catch (error) {
      setState((previous) => ({
        phase: "error",
        message: error instanceof Error ? error.message : String(error),
        ...(previous.report ? { report: previous.report } : {}),
      }));
    }
  };

  const report = state.report;
  return (
    <section
      className={compact ? "pt-1" : "shrink-0 border-t border-border bg-background px-3 py-2"}
      aria-label="Content Credentials"
      data-testid="media-credentials-panel"
      data-presence={report?.presence ?? "not-read"}
      data-verification={report?.verification ?? "not-run"}
    >
      <div className="flex flex-wrap items-center gap-2">
        {compact ? null : <span className="text-ui-sm font-medium text-foreground">Content Credentials</span>}
        {report ? (
          <Badge variant={report.verification === "invalid" || report.presence === "stripped" ? "destructive" : report.verification === "valid" ? "secondary" : "outline"} data-testid="media-credentials-status">
            <StatusIcon report={report} />
            {statusLabel(report)}
          </Badge>
        ) : null}
        <Button type="button" size="sm" variant="outline" disabled={state.phase === "working"} onClick={() => void verify()} data-testid="media-credentials-verify">
          {state.phase === "working" ? "Verifying…" : compact ? "Verify" : state.phase === "done" ? "Verify again" : "Verify on this Mac"}
        </Button>
        {report ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => setExpanded((value) => !value)} aria-expanded={expanded} data-testid="media-credentials-toggle">
            {expanded ? "Hide details" : "Details"}
          </Button>
        ) : null}
      </div>
      <p className={compact ? "sr-only" : "mt-1 text-ui-sm text-foreground-subtle"} data-testid="media-credentials-summary">
        {report ? report.summary : "Not checked. Verify reads the file on this Mac; nothing is uploaded."}
      </p>
      {state.phase === "error" ? (
        <p className="mt-1 text-ui-sm text-destructive" role="alert">
          Verification did not run: {state.message}
        </p>
      ) : null}
      {report && expanded && compact ? <p className="mt-1 text-ui-sm text-foreground">{report.summary}</p> : null}
      {report && expanded ? <Details report={report} /> : null}
    </section>
  );
}
