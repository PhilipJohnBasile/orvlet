// Settings → Instructions & rules (specs/config-inheritance.md, "Interface"): what the active
// project inherits from other agent tools, where each item comes from and whether it is in effect.
import { SettingsNoProjectNotice } from "@/settings/SettingsNoProjectNotice.js";
import { useState } from "react";
import { RotateCcw } from "lucide-react";
import {
  INHERITED_TOOL_LABELS,
  type ConfigInheritanceSnapshot,
  type ConfigInheritanceUpdate,
  type InheritedActivation,
  type InheritedItemKind,
  type InheritedItemStatus,
  type InheritedItemView,
} from "@orvlet/shared/config-inheritance";
import {
  TID_SETTINGS_INSTRUCTIONS_RULES_ITEM,
  TID_SETTINGS_INSTRUCTIONS_RULES_RESCAN,
  TID_SETTINGS_INSTRUCTIONS_RULES_REVIEW,
  TID_SETTINGS_INSTRUCTIONS_RULES_SOURCE,
  testId,
  type WorkspacePurpose,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useConfigInheritance } from "@/hooks/useConfigInheritance.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { resolveWorkspaceFileSearchTarget } from "@/settings/workspaceFileSearchTarget.js";
import { McpInheritanceApprovalDialog } from "@/settings/McpInheritanceApprovalDialog.js";
import { CanvasesSettingsCard } from "@/settings/CanvasesSettingsCard.js";

interface InstructionsRulesSectionProps {
  workspacePath?: string | null;
  workspaceIdentity?: string;
  workspacePurpose?: WorkspacePurpose;
  workspaceLabel?: string;
}

type Translate = (id: string, values?: Record<string, string | number>) => string;

const ITEM_GROUPS: Array<{ titleId: string; kinds: readonly InheritedItemKind[] }> = [
  { titleId: "settings.instructionsRules.group.instructions", kinds: ["instructions"] },
  { titleId: "settings.instructionsRules.group.rules", kinds: ["rule"] },
  { titleId: "settings.instructionsRules.group.skills", kinds: ["skill"] },
  { titleId: "settings.instructionsRules.group.mcp", kinds: ["mcpServer"] },
  { titleId: "settings.instructionsRules.group.notLoaded", kinds: ["command", "agent", "hook", "permissions"] },
];

const STATUS_BADGE: Record<InheritedItemStatus, "secondary" | "outline" | "destructive"> = {
  active: "secondary",
  shadowed: "outline",
  blocked: "destructive",
  off: "outline",
  needsApproval: "outline",
  notLoaded: "outline",
};

export function InstructionsRulesSection(props: InstructionsRulesSectionProps) {
  const { intl } = useOrvletIntl();
  const target = resolveWorkspaceFileSearchTarget(props);
  if (target.kind === "none") {
    return (
      <div className="space-y-3">
        <p className="text-ui-base leading-6 text-foreground-subtle">
          {intl.formatMessage({ id: "settings.instructionsRules.description" })}
        </p>
        <SettingsNoProjectNotice testId="instructions-rules-no-project">
          {intl.formatMessage({ id: "settings.instructionsRules.noProject" })}
        </SettingsNoProjectNotice>
      </div>
    );
  }
  return (
    <ActiveInstructionsRules
      workspacePath={target.path}
      workspaceIdentity={props.workspaceIdentity}
      projectName={target.name}
    />
  );
}

function activationText(t: Translate, activation: InheritedActivation | undefined): string | null {
  if (!activation) return null;
  switch (activation.mode) {
    case "always":
      return t("settings.instructionsRules.activation.always");
    case "glob":
      return t("settings.instructionsRules.activation.glob", { globs: activation.globs.join(", ") });
    case "onRequest":
      return t("settings.instructionsRules.activation.onRequest", { description: activation.description });
    case "manual":
      return t("settings.instructionsRules.activation.manual");
  }
}

function ActiveInstructionsRules({
  workspacePath,
  workspaceIdentity,
  projectName,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  projectName: string;
}) {
  const { intl } = useOrvletIntl();
  const t: Translate = (id, values) => intl.formatMessage({ id }, values);
  const { state, busy, rescan, update } = useConfigInheritance({ workspacePath, workspaceIdentity });
  const [actionError, setActionError] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<InheritedItemView | null>(null);

  const apply = async (change: ConfigInheritanceUpdate): Promise<boolean> => {
    setActionError(null);
    try {
      await update(change);
      return true;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      logger.warn("[config-inheritance] change failed", { action: change.action, error: message });
      setActionError(t("settings.instructionsRules.saveFailed", { message }));
      return false;
    }
  };

  const header = (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0 space-y-1">
        <p className="text-ui-base leading-6 text-foreground-subtle">
          {t("settings.instructionsRules.projectDescription", { project: projectName })}
        </p>
        <p className="text-ui-sm leading-5 text-foreground-subtlest">{t("settings.instructionsRules.appliesNext")}</p>
      </div>
      <Button
        variant="outline"
        size="sm"
        disabled={busy}
        data-testid={TID_SETTINGS_INSTRUCTIONS_RULES_RESCAN}
        onClick={() => {
          setActionError(null);
          void rescan();
        }}
      >
        <RotateCcw className="size-3.5" aria-hidden="true" />
        {t("settings.instructionsRules.rescan")}
      </Button>
    </div>
  );

  if (state.kind !== "ready") {
    const message =
      state.kind === "loading"
        ? t("settings.instructionsRules.loading")
        : state.kind === "unavailable"
          ? t("settings.instructionsRules.unavailable")
          : t("settings.instructionsRules.loadFailed", { message: state.message });
    return (
      <div className="space-y-4">
        {header}
        <SettingsGroupCard>
          <div
            role={state.kind === "error" ? "alert" : undefined}
            className={
              state.kind === "error"
                ? "px-4 py-3 text-ui-base leading-6 text-destructive"
                : "px-4 py-3 text-ui-base leading-6 text-foreground-subtle"
            }
          >
            {message}
          </div>
        </SettingsGroupCard>
        <CanvasesSettingsCard
          workspacePath={workspacePath}
          {...(workspaceIdentity ? { workspaceIdentity } : {})}
        />
      </div>
    );
  }

  const snapshot = state.snapshot;
  const locked = busy || Boolean(snapshot.settingsError);
  const external = snapshot.items.filter((item) => item.tool !== "orvlet");

  return (
    <div className="space-y-6">
      {header}
      {snapshot.settingsError ? (
        <p role="alert" className="text-ui-base leading-6 text-destructive">
          {t("settings.instructionsRules.settingsUnreadable", {
            message: snapshot.settingsError,
            path: snapshot.settingsPath,
          })}
        </p>
      ) : null}
      {actionError ? (
        <p role="alert" className="text-ui-base leading-6 text-destructive">
          {actionError}
        </p>
      ) : null}

      {external.length === 0 ? (
        <SettingsGroupCard>
          <div className="px-4 py-3 text-ui-base leading-6 text-foreground-subtle" data-testid="instructions-rules-empty">
            {t("settings.instructionsRules.empty")}
          </div>
        </SettingsGroupCard>
      ) : (
        <SourcesSubsection snapshot={snapshot} t={t} locked={locked} apply={apply} />
      )}

      {ITEM_GROUPS.map((group) => {
        const items = snapshot.items.filter((item) => group.kinds.includes(item.kind));
        if (items.length === 0) return null;
        return (
          <SettingsSubsection key={group.titleId} title={t(group.titleId)}>
            {items.map((item) => (
              <ItemRow
                key={item.id}
                item={item}
                t={t}
                locked={locked}
                apply={apply}
                onReview={() => setReviewing(item)}
              />
            ))}
          </SettingsSubsection>
        );
      })}

      {snapshot.diagnostics.length > 0 ? (
        <SettingsSubsection title={t("settings.instructionsRules.diagnostics")}>
          <ul className="space-y-1 px-4 py-3 text-ui-sm leading-5 text-foreground-subtle">
            {snapshot.diagnostics.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </SettingsSubsection>
      ) : null}

      <CanvasesSettingsCard
        workspacePath={workspacePath}
        {...(workspaceIdentity ? { workspaceIdentity } : {})}
      />

      <McpInheritanceApprovalDialog
        item={reviewing}        folderTrusted={snapshot.folderTrusted}
        busy={busy}
        onOpenChange={(open) => {
          if (!open) setReviewing(null);
        }}
        onApprove={async (item) => {
          if (!item.mcp) return;
          const ok = await apply({ action: "approveMcpServer", itemId: item.id, sourceHash: item.mcp.sourceHash });
          if (ok) setReviewing(null);
        }}
        onRevoke={async (item) => {
          const ok = await apply({ action: "revokeMcpServer", itemId: item.id });
          if (ok) setReviewing(null);
        }}
      />
    </div>
  );
}

function SourcesSubsection({
  snapshot,
  t,
  locked,
  apply,
}: {
  snapshot: ConfigInheritanceSnapshot;
  t: Translate;
  locked: boolean;
  apply: (change: ConfigInheritanceUpdate) => Promise<boolean>;
}) {
  const groups = snapshot.sources.filter((source) => source.tool !== "orvlet");
  return (
    <SettingsSubsection
      title={t("settings.instructionsRules.sources")}
      description={t("settings.instructionsRules.sourcesDescription")}
    >
      {groups.map((source) => {
        const label = t(
          source.scope === "project"
            ? "settings.instructionsRules.sourceProject"
            : "settings.instructionsRules.sourceUser",
          { tool: INHERITED_TOOL_LABELS[source.tool] },
        );
        return (
          <SettingsRow
            key={`${source.tool}:${source.scope}`}
            label={label}
            description={t(
              source.itemCount === 1
                ? "settings.instructionsRules.sourceCount.one"
                : "settings.instructionsRules.sourceCount.other",
              { count: source.itemCount },
            )}
            control={
              <Switch
                aria-label={label}
                checked={source.enabled}
                disabled={locked || !source.toggleable}
                data-testid={testId(TID_SETTINGS_INSTRUCTIONS_RULES_SOURCE, `${source.tool}-${source.scope}`)}
                onCheckedChange={(enabled) => {
                  if (source.tool === "orvlet") return;
                  void apply({ action: "setSourceEnabled", tool: source.tool, scope: source.scope, enabled });
                }}
              />
            }
          />
        );
      })}
    </SettingsSubsection>
  );
}

function ItemRow({
  item,
  t,
  locked,
  apply,
  onReview,
}: {
  item: InheritedItemView;
  t: Translate;
  locked: boolean;
  apply: (change: ConfigInheritanceUpdate) => Promise<boolean>;
  onReview: () => void;
}) {
  const origin = t(
    item.scope === "project" ? "settings.instructionsRules.originProject" : "settings.instructionsRules.originUser",
    { tool: INHERITED_TOOL_LABELS[item.tool] },
  );
  const activation = item.kind === "instructions" || item.kind === "rule" ? activationText(t, item.activation) : null;
  const isMcp = item.kind === "mcpServer";
  const approved = Boolean(item.mcp && item.mcp.approvedHash === item.mcp.sourceHash);
  const details = [
    ...item.findings.map((finding) => finding.label),
    ...(item.detail ? [item.detail] : []),
  ];

  return (
    <SettingsRow
      label={
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 break-words">{item.name}</span>
          <Badge variant={STATUS_BADGE[item.status]}>{t(`settings.instructionsRules.status.${item.status}`)}</Badge>
          {item.truncated ? <Badge variant="outline">{t("settings.instructionsRules.truncated")}</Badge> : null}
        </span>
      }
      description={
        <span className="block space-y-0.5">
          <span className="block">
            {origin} · <span className="font-mono text-ui-sm break-all">{item.displayPath}</span>
          </span>
          {activation ? <span className="block">{activation}</span> : null}
          {item.statusReason ? <span className="block">{item.statusReason}</span> : null}
        </span>
      }
      detail={
        details.length > 0 ? (
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface px-3 py-2 font-mono text-ui-sm text-foreground-subtle">
            {details.join("\n")}
          </pre>
        ) : undefined
      }
      control={
        <div className="flex items-center gap-2" data-testid={testId(TID_SETTINGS_INSTRUCTIONS_RULES_ITEM, item.id)}>
          {isMcp && item.toggleable ? (
            <Button
              variant="outline"
              size="sm"
              disabled={locked}
              data-testid={testId(TID_SETTINGS_INSTRUCTIONS_RULES_REVIEW, item.id)}
              onClick={onReview}
            >
              {t("settings.instructionsRules.review")}
            </Button>
          ) : null}
          {item.toggleable ? (
            <Switch
              aria-label={t("settings.instructionsRules.toggleItem", { name: item.name })}
              checked={item.enabled}
              disabled={locked}
              onCheckedChange={(enabled) => {
                // Turning on an MCP server that is not approved for the current file opens the review.
                if (isMcp && enabled && !approved) {
                  onReview();
                  return;
                }
                void apply({ action: "setItemEnabled", itemId: item.id, enabled });
              }}
            />
          ) : null}
        </div>
      }
    />
  );
}
