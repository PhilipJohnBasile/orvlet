/**
 * Review and run-result cards of Settings → Extensions → VS Code extensions (sandboxed) (row 1611
 * class 2, specs/cross-editor-executable-translation.md, "Class 2").
 */
import type { ForeignExtensionOperations, ForeignExtensionReview, ForeignExtensionRunResult } from "@orvlet/shared/foreign-extension-contract";
import { Button } from "@/components/ui/button.js";

/** The Local Host operations the section uses; each is optional (absent on hosts without them). */
export type ForeignExtensionService = Partial<ForeignExtensionOperations>;

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
export const short = (hash: string) => hash.slice(0, 12);
export const fieldClass = "min-w-0 rounded-md border border-border bg-background px-2 py-1 text-ui-sm text-foreground";

export function ForeignExtensionReviewCard({
  review,
  consent,
  busy,
  onConsent,
  onCancel,
  onInstall,
}: {
  review: ForeignExtensionReview;
  consent: boolean;
  busy: boolean;
  onConsent: (value: boolean) => void;
  onCancel: () => void;
  onInstall: () => void;
}) {
  const { analysis } = review;
  const source = review.source.kind === "open-vsx" ? `Open VSX ${review.source.namespace}.${review.source.name}` : `file ${review.source.fileName}`;
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-border bg-card p-2" data-testid="foreign-ext-review-card">
      <p className="text-ui-base font-semibold text-foreground">
        {analysis.displayName ?? analysis.name ?? "Unnamed extension"}{" "}
        <span className="font-normal text-foreground-subtle">
          · {analysis.id ?? "no id"} {analysis.version ?? ""}
        </span>
      </p>
      <p className="text-ui-sm text-foreground-subtle">
        From {source} · SHA-256 {short(review.packageSha256)}
        {review.source.kind === "open-vsx"
          ? review.registrySha256Verified
            ? " · matches the SHA-256 Open VSX publishes"
            : " · Open VSX published no SHA-256 to compare"
          : ""}
        {review.registry?.verified ? " · Publisher verified by Open VSX" : ""}
        {review.registry?.deprecated ? " · Deprecated" : ""} · {review.fileCount} files
        {analysis.enginesVscode ? ` · engines.vscode ${analysis.enginesVscode}` : ""}
        {review.installedVersion ? ` · replaces installed ${review.installedVersion}` : ""}
      </p>
      {analysis.supported ? (
        <p className="text-ui-sm text-foreground" data-testid="foreign-ext-supported">
          Can run in the sandbox. Commands: {analysis.commands.map((command) => command.title).join(", ")}.
          {analysis.notUsed.length ? ` Not used here: ${analysis.notUsed.join(", ")}.` : ""}
        </p>
      ) : (
        <p className="text-ui-sm text-foreground" data-testid="foreign-ext-unsupported">
          Cannot run in the sandbox: {analysis.reasons.join(" ")}
        </p>
      )}
      <p className="text-ui-sm font-medium text-foreground">License</p>
      <pre
        className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-background p-2 font-mono text-ui-xs text-foreground"
        data-testid="foreign-ext-license"
      >
        {review.consentText}
      </pre>
      <label className="flex items-center gap-2 text-ui-sm text-foreground">
        <input type="checkbox" checked={consent} onChange={(event) => onConsent(event.target.checked)} data-testid="foreign-ext-consent" />
        {review.license.declared || review.license.text
          ? "I accept this license for this package."
          : "No license is stated; I accept installing it without one."}
      </label>
      <div className="flex gap-2">
        <Button size="sm" disabled={busy || !consent || !analysis.supported} onClick={onInstall} data-testid="foreign-ext-install">
          Install
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

export function ForeignExtensionRunResult({
  result,
  disabled,
  note,
  onWrite,
}: {
  result: ForeignExtensionRunResult;
  disabled: boolean;
  note: string | null;
  onWrite: () => void;
}) {
  return (
    <div className="flex flex-col gap-1 rounded-md border border-border bg-card p-2 text-ui-sm" data-testid="foreign-ext-result-card" data-ok={result.ok ? "true" : "false"}>
      <p className="font-medium text-foreground" data-testid="foreign-ext-result-summary">
        {result.ok
          ? result.changed
            ? `${result.command} ran in the sandbox and changed ${result.relativePath} (${result.editCount} edit${result.editCount === 1 ? "" : "s"}). Not written yet.`
            : `${result.command} ran in the sandbox and made no change.`
          : `${result.command} failed: ${result.error ?? "unknown error"}`}
      </p>
      {result.messages.map((message, index) => (
        <p key={`m${index}`} className="text-foreground" data-testid="foreign-ext-message">
          {message.level === "info" ? "Message" : message.level === "warning" ? "Warning" : "Error"}: {message.text}
        </p>
      ))}
      {result.unsupported.map((entry, index) => (
        <p key={`u${index}`} className="text-foreground-subtle" data-testid="foreign-ext-unsupported-api">
          Not available: {entry.name} — {entry.detail}
        </p>
      ))}
      {result.statusBar.filter((item) => item.visible && item.text).slice(-3).map((item, index) => (
        <p key={`s${index}`} className="text-foreground-subtle">
          Status bar: {item.text}
        </p>
      ))}
      {result.output.length ? (
        <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-background p-2 font-mono text-ui-xs" data-testid="foreign-ext-output">
          {result.output.map((entry) => `[${entry.channel}] ${entry.text}`).join("")}
        </pre>
      ) : null}
      {result.ok && result.changed && result.resultText !== undefined ? (
        <>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-background p-2 font-mono text-ui-xs" data-testid="foreign-ext-result-text">
            {result.resultText}
          </pre>
          <div>
            <Button size="sm" disabled={disabled} onClick={onWrite} data-testid="foreign-ext-write">
              Write to file
            </Button>
          </div>
        </>
      ) : null}
      <p className="text-foreground-subtle">
        Ran in {result.durationMs} ms in the macOS sandbox (profile {short(result.sandbox.profileSha256)}).
      </p>
      {note ? <p className="text-foreground">{note}</p> : null}
    </div>
  );
}
