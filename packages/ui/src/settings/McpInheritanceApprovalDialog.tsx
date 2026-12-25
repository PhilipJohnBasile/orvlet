// One-time approval of an MCP server declared by another agent tool (specs/config-inheritance.md,
// "Safety"): shows the exact command and arguments or URL, and only the NAMES of environment
// variables and headers, plus which of this computer's environment variables (names only) are
// expanded into which environment/header values. Approval is tied to the source file's hash, which
// covers those references.
import type { ReactNode } from "react";
import { INHERITED_TOOL_LABELS, type InheritedItemView } from "@orvlet/shared/config-inheritance";
import { TID_SETTINGS_INSTRUCTIONS_RULES_APPROVE } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { formatInheritedMcpValueReferences } from "./inheritedMcpServers.js";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-ui-sm font-medium text-foreground-subtle">{label}</div>
      <div className="rounded-lg bg-surface px-3 py-2 font-mono text-ui-sm break-all whitespace-pre-wrap text-foreground">
        {children}
      </div>
    </div>
  );
}

export function McpInheritanceApprovalDialog({
  item,
  folderTrusted,
  busy,
  onOpenChange,
  onApprove,
  onRevoke,
}: {
  item: InheritedItemView | null;
  folderTrusted: boolean;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onApprove: (item: InheritedItemView) => Promise<void>;
  onRevoke: (item: InheritedItemView) => Promise<void>;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string>) => intl.formatMessage({ id }, values);
  const mcp = item?.mcp;
  const approved = Boolean(mcp && mcp.approvedHash === mcp.sourceHash);
  const changed = Boolean(mcp?.approvedHash && mcp.approvedHash !== mcp.sourceHash);
  const none = t("settings.instructionsRules.approval.none");
  const references = formatInheritedMcpValueReferences(mcp?.valueReferences);

  return (
    <Dialog open={Boolean(item && mcp)} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100vh-2rem)] w-[520px] overflow-y-auto border-border bg-card p-5">
        {item && mcp ? (
          <>
            <DialogHeader>
              <DialogTitle className="text-ui-xl font-medium">
                {t("settings.instructionsRules.approval.title", { name: item.name })}
              </DialogTitle>
              <DialogDescription className="text-ui-base leading-6 text-foreground-subtle">
                {t("settings.instructionsRules.approval.body", { tool: INHERITED_TOOL_LABELS[item.tool] })}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3">
              {changed ? (
                <p role="alert" className="text-ui-base leading-6 text-warning">
                  {t("settings.instructionsRules.approval.changed")}
                </p>
              ) : null}
              <Field label={t("settings.instructionsRules.approval.source")}>{item.displayPath}</Field>
              <Field label={t("settings.instructionsRules.approval.transport")}>{mcp.transport}</Field>
              {mcp.transport === "stdio" ? (
                <>
                  <Field label={t("settings.instructionsRules.approval.command")}>{mcp.command ?? none}</Field>
                  <Field label={t("settings.instructionsRules.approval.args")}>
                    {mcp.args.length > 0 ? mcp.args.map((arg) => JSON.stringify(arg)).join(" ") : none}
                  </Field>
                  <Field label={t("settings.instructionsRules.approval.envKeys")}>
                    {mcp.envKeys.length > 0 ? mcp.envKeys.join(", ") : none}
                  </Field>
                  <Field label={t("settings.instructionsRules.approval.envReferences")}>
                    {references.length > 0 ? references.join("\n") : none}
                  </Field>
                </>
              ) : (
                <>
                  <Field label={t("settings.instructionsRules.approval.url")}>{mcp.url ?? none}</Field>
                  <Field label={t("settings.instructionsRules.approval.headerKeys")}>
                    {mcp.headerKeys.length > 0 ? mcp.headerKeys.join(", ") : none}
                  </Field>
                  <Field label={t("settings.instructionsRules.approval.headerReferences")}>
                    {references.length > 0 ? references.join("\n") : none}
                  </Field>
                </>
              )}
              <p className="text-ui-sm leading-5 text-foreground-subtle">
                {t("settings.instructionsRules.approval.valuesHidden")}
              </p>
              {!folderTrusted ? (
                <p className="text-ui-sm leading-5 text-foreground-subtle">
                  {t("settings.instructionsRules.approval.untrustedFolder")}
                </p>
              ) : null}
            </div>
            <DialogFooter className="gap-2 pt-2">
              {approved ? (
                <Button variant="outline" disabled={busy} onClick={() => void onRevoke(item)}>
                  {t("settings.instructionsRules.approval.revoke")}
                </Button>
              ) : null}
              <DialogClose asChild>
                <Button variant="outline">{t("common.cancel")}</Button>
              </DialogClose>
              {!approved || !item.enabled ? (
                <Button
                  disabled={busy}
                  data-testid={TID_SETTINGS_INSTRUCTIONS_RULES_APPROVE}
                  onClick={() => void onApprove(item)}
                >
                  {t("settings.instructionsRules.approval.approve")}
                </Button>
              ) : null}
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
