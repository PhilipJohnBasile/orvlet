// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pre-Run Agent Boundary List Contract Card & Confirmed One-Click Atomic Kill Switch
 * (specs/agent-boundary-list-contract.md, ledger row #3284).
 */
import { useMemo, useState } from "react";
import { Download, FileJson, Shield, WifiOff } from "lucide-react";
import {
  compileBoundaryListContract,
  exportBoundaryListJson,
  exportBoundaryListMarkdown,
  type AgentBoundaryListContract,
  type BoundaryListContractInput,
} from "@orvlet/shared/boundary-list-contract";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import {
  BoundaryKillSwitchResultBanner,
  BoundaryKillSwitchTrigger,
  type BoundaryKillSwitchUiError,
  type BoundaryKillSwitchUiReport,
} from "./BoundaryKillSwitchControl.js";

export type { BoundaryKillSwitchUiError, BoundaryKillSwitchUiReport };

export interface BoundaryListCardProps {
  /** Pass `policyInput` for immediate live re-projection on every policy change, or a pre-compiled `contract`. */
  readonly policyInput?: BoundaryListContractInput;
  readonly contract?: AgentBoundaryListContract;
  readonly activeTurnCount?: number;
  readonly activeScheduleCount?: number;
  readonly onExportMarkdown?: (
    markdown: string,
    contract: AgentBoundaryListContract,
  ) => void | Promise<void>;
  readonly onExportJson?: (
    json: string,
    contract: AgentBoundaryListContract,
  ) => void | Promise<void>;
  readonly onTriggerKillSwitch?: (
    contract: AgentBoundaryListContract,
  ) => Promise<BoundaryKillSwitchUiReport>;
  readonly className?: string;
}

function enforcementBadgeVariant(
  enforcement: "ask-every-time" | "ask" | "deny" | "blocked-offline",
): "outline" | "secondary" | "destructive" {
  if (enforcement === "deny" || enforcement === "blocked-offline") return "destructive";
  if (enforcement === "ask-every-time") return "secondary";
  return "outline";
}

function ScopeList({
  items,
  emptyLabel,
  testId,
}: {
  items: readonly string[];
  emptyLabel: string;
  testId: string;
}) {
  if (items.length === 0) {
    return (
      <p data-testid={testId} className="text-ui-sm text-foreground-subtlest">
        {emptyLabel}
      </p>
    );
  }
  return (
    <ul data-testid={testId} className="flex flex-col gap-1">
      {items.map((item) => (
        <li key={item} className="truncate font-mono text-ui-sm text-foreground">
          {item}
        </li>
      ))}
    </ul>
  );
}

export function BoundaryListCard({
  policyInput,
  contract: providedContract,
  activeTurnCount = 0,
  activeScheduleCount = 0,
  onExportMarkdown,
  onExportJson,
  onTriggerKillSwitch,
  className,
}: BoundaryListCardProps) {
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [killPending, setKillPending] = useState(false);
  const [killReport, setKillReport] = useState<BoundaryKillSwitchUiReport | null>(null);
  const [killError, setKillError] = useState<string | null>(null);

  const contract = useMemo(() => {
    if (policyInput) return compileBoundaryListContract(policyInput);
    if (providedContract) return providedContract;
    throw new Error("BoundaryListCard requires either policyInput or contract.");
  }, [policyInput, providedContract]);

  const handleExportMarkdown = async () => {
    await onExportMarkdown?.(exportBoundaryListMarkdown(contract), contract);
    setExportNotice("Exported Markdown boundary contract.");
  };

  const handleExportJson = async () => {
    await onExportJson?.(exportBoundaryListJson(contract), contract);
    setExportNotice("Exported JSON boundary contract.");
  };

  const handleConfirmKillSwitch = async () => {
    if (!onTriggerKillSwitch || killPending) return;
    setKillPending(true);
    setKillError(null);
    try {
      setKillReport(await onTriggerKillSwitch(contract));
    } catch (error) {
      setKillError(error instanceof Error ? error.message : String(error));
    } finally {
      setKillPending(false);
    }
  };

  return (
    <section
      data-testid="boundary-list-card"
      className={cn(
        "flex flex-col gap-4 rounded-xl border border-card-border bg-card p-4 text-foreground",
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Shield className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
            <h3 className="text-ui-base font-medium text-foreground">{contract.subjectTitle}</h3>
            <Badge variant="outline">
              {contract.subjectKind === "scheduled-automation"
                ? "Scheduled automation"
                : "Autonomous task"}
            </Badge>
            <Badge
              variant={contract.sandbox.mode === "full-access" ? "destructive" : "secondary"}
              data-testid="boundary-sandbox-badge"
            >
              Sandbox: {contract.sandbox.mode}
            </Badge>
            {contract.network.offlineMode ? (
              <Badge variant="destructive" data-testid="boundary-offline-badge">
                <WifiOff className="size-3" aria-hidden="true" />
                Work offline
              </Badge>
            ) : null}
          </div>
          <p className="truncate font-mono text-ui-xs text-foreground-subtle">
            Workspace: {contract.workspaceKey}
          </p>
        </div>
        <Badge
          variant="outline"
          data-testid="boundary-fingerprint"
          title={`SHA-256: ${contract.fingerprintSha256}`}
          className="font-mono"
        >
          sha256:{contract.fingerprintSha256.slice(0, 12)}
        </Badge>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-3">
          <span className="text-ui-sm font-medium text-foreground-subtle">Readable scopes</span>
          <ScopeList
            items={contract.filesystem.readableScopes}
            emptyLabel="No readable roots configured"
            testId="boundary-readable-scopes"
          />
          {contract.filesystem.deniedReadPaths.length > 0 ? (
            <div className="border-t border-border pt-2">
              <span className="text-ui-xs font-medium text-destructive">Denied reads</span>
              <ScopeList
                items={contract.filesystem.deniedReadPaths}
                emptyLabel="None"
                testId="boundary-denied-reads"
              />
            </div>
          ) : null}
        </div>

        <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-3">
          <span className="text-ui-sm font-medium text-foreground-subtle">Writable scopes</span>
          <ScopeList
            items={contract.filesystem.writableScopes}
            emptyLabel="Read-only"
            testId="boundary-writable-scopes"
          />
          <p className="text-ui-xs text-foreground-subtle">
            Outside workspace writes: {contract.filesystem.outsideWrites} · Enforcement:{" "}
            {contract.sandbox.enforcement}
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-ui-sm font-medium text-foreground-subtle">
            Allowed network destinations
          </span>
          <Badge variant="outline" data-testid="boundary-network-mode">
            {contract.network.policyMode}
          </Badge>
        </div>
        <ScopeList
          items={contract.network.allowedDestinations}
          emptyLabel={
            contract.network.offlineMode
              ? "Blocked by Work offline"
              : "No outbound network destinations allowed"
          }
          testId="boundary-network-destinations"
        />
      </div>

      <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-ui-sm font-medium text-foreground-subtle">
            Irreversible-action gates
          </span>
          <span className="text-ui-xs text-foreground-subtle">
            Mode: {contract.approvalGates.permissionMode} · Rules:{" "}
            {contract.approvalGates.permissionRules.deny.length} deny,{" "}
            {contract.approvalGates.permissionRules.ask.length} ask,{" "}
            {contract.approvalGates.permissionRules.allow.length} allow
          </span>
        </div>
        <ul data-testid="boundary-irreversible-gates" className="flex flex-col gap-1.5">
          {contract.approvalGates.irreversibleActionGates.map((gate) => (
            <li key={gate.id} className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-ui-sm text-foreground">{gate.label}</span>
              <Badge variant={enforcementBadgeVariant(gate.enforcement)}>{gate.enforcement}</Badge>
            </li>
          ))}
        </ul>
      </div>

      <div data-testid="boundary-connectors-mcp" className="grid gap-3 md:grid-cols-2">
        <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-surface p-3">
          <span className="text-ui-sm font-medium text-foreground-subtle">Active connectors</span>
          {contract.connectors.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtlest">No connectors enabled</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {contract.connectors.map((connector) => (
                <li key={connector.id} className="text-ui-sm text-foreground">
                  <span className="font-medium">{connector.label}</span>{" "}
                  <span className="text-ui-xs text-foreground-subtle">
                    ({connector.allowedTools.length} tools
                    {connector.alwaysAskTools.length > 0
                      ? `, ${connector.alwaysAskTools.length} always-ask`
                      : ""}
                    {connector.blockedOfflineTools.length > 0
                      ? `, ${connector.blockedOfflineTools.length} offline-blocked`
                      : ""}
                    )
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-surface p-3">
          <span className="text-ui-sm font-medium text-foreground-subtle">
            MCP servers & tool filters
          </span>
          {contract.mcpServers.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtlest">No active MCP servers</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {contract.mcpServers.map((server) => (
                <li key={server.name} className="text-ui-sm text-foreground">
                  <span className="font-mono font-medium">{server.name}</span>{" "}
                  <span className="text-ui-xs text-foreground-subtle">
                    ({server.transport}, filter: {server.toolFilterMode}
                    {server.allowedTools.length > 0
                      ? `, allow: ${server.allowedTools.join(", ")}`
                      : ""}
                    {server.deniedTools.length > 0
                      ? `, deny: ${server.deniedTools.join(", ")}`
                      : ""}
                    )
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="boundary-export-markdown"
            onClick={() => void handleExportMarkdown()}
          >
            <Download className="size-3.5" aria-hidden="true" />
            Export Markdown
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="boundary-export-json"
            onClick={() => void handleExportJson()}
          >
            <FileJson className="size-3.5" aria-hidden="true" />
            Export JSON
          </Button>
          {exportNotice ? (
            <span data-testid="boundary-export-status" className="text-ui-xs text-foreground-subtle">
              {exportNotice}
            </span>
          ) : null}
        </div>

        {onTriggerKillSwitch ? (
          <BoundaryKillSwitchTrigger
            contract={contract}
            activeTurnCount={activeTurnCount}
            activeScheduleCount={activeScheduleCount}
            pending={killPending}
            onConfirm={handleConfirmKillSwitch}
          />
        ) : null}
      </div>

      <BoundaryKillSwitchResultBanner report={killReport} error={killError} />
    </section>
  );
}
