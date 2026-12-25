import { ShieldAlert } from "lucide-react";
import type { ReactNode } from "react";

// Building blocks of the orvlet:// link confirmation sheet (specs/orvlet-links.md).

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function Field({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  return (
    <div className="space-y-1" data-testid={testId}>
      <div className="text-ui-sm font-medium text-foreground-subtle">{label}</div>
      <div className="min-w-0 text-ui-base text-foreground">{children}</div>
    </div>
  );
}

export function Exact({ value, testId }: { value: string; testId?: string }) {
  return (
    <pre
      data-testid={testId}
      className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-card px-2 py-1.5 font-mono text-ui-sm text-foreground"
    >
      {value}
    </pre>
  );
}

export function UntrustedNotice({ action }: { action: string }) {
  return (
    <div className="flex gap-2 rounded-md border border-border bg-card px-3 py-2 text-ui-sm text-foreground">
      <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
      <p>
        This link was opened from outside Orvlet. Anyone can make such a link, so check every field below.
        Nothing is saved or run until you press {action}.
      </p>
    </div>
  );
}

export function SourceField({ url }: { url: string }) {
  return (
    <Field label="Source: an orvlet:// link opened by another app" testId="orvlet-link-source">
      <Exact value={url} />
    </Field>
  );
}
