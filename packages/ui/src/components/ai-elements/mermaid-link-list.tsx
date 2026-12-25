// Links of a Mermaid diagram with a confirmation dialog that shows the real destination (row 2554).
import { LinkIcon } from "lucide-react";
import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { MermaidLink } from "@/lib/mermaidLinks.js";

export function MermaidLinkList({ links }: { links: MermaidLink[] }) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const [pending, setPending] = useState<MermaidLink | null>(null);
  if (links.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5 border-t border-card-border px-3 py-2" data-mermaid-links="">
      {links.map((link) => (
        <button
          key={`${link.nodeId}:${link.url}`}
          type="button"
          className="inline-flex max-w-full items-center gap-1 rounded border border-card-border px-1.5 py-0.5 text-ui-sm text-foreground-subtle hover:bg-surface-hover"
          title={link.tooltip ?? link.url}
          onClick={() => setPending(link)}
        >
          <LinkIcon className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{link.nodeId}</span>
        </button>
      ))}
      <AlertDialog open={pending !== null} onOpenChange={(open) => !open && setPending(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{intl.formatMessage({ id: "codeBlock.mermaid.linkTitle" })}</AlertDialogTitle>
            <AlertDialogDescription>
              {intl.formatMessage({ id: "codeBlock.mermaid.linkDescription" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <p className="break-all rounded bg-surface px-2 py-1 font-mono text-ui-sm" data-mermaid-link-url="">
            {pending?.url}
          </p>
          <AlertDialogFooter>
            <AlertDialogCancel>{intl.formatMessage({ id: "codeBlock.mermaid.linkCancel" })}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (pending) void platform?.openExternal(pending.url);
                setPending(null);
              }}
            >
              {intl.formatMessage({ id: "codeBlock.mermaid.linkOpen" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
