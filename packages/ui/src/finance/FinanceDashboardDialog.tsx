// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Finance dashboard (specs/personal-finance-workspace.md, "Desktop dashboard", row 1485): read-only
// connections to statement files the user chooses, spending, subscription, upcoming-payment and goal
// reports where every row keeps its currency and statement date, temporary reports that store
// nothing, and an optional summary in a temporary chat built from the report text only. The Local
// Host owns the store; nothing here can pay, transfer or trade.
import { useCallback, useEffect, useState } from "react";
import type { FinanceOverview, FinanceReportKind, FinanceReportResult, IFinanceService } from "@orvlet/services";
import { formatMinor } from "@orvlet/shared/finance-analysis";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { requestStartSuggestedTask } from "@/lib/suggestedTaskStart.js";
import { errorText, type ProjectAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";

const KIND_LABELS: Record<FinanceReportKind, string> = {
  spending: "Spending",
  subscriptions: "Subscriptions",
  upcoming: "Upcoming payments",
  goals: "Goals",
};

/** One table row per report row; every row names its currency and the statement date it rests on. */
export function financeReportRows(result: FinanceReportResult): Array<{ key: string; cells: string[] }> {
  const report = result.report;
  const source = (row: { statementDate: string; currency: string }) => `${row.statementDate || "unknown"} · ${row.currency}`;
  if (report.kind === "spending") {
    return report.rows.flatMap((row) => [
      { key: `${row.currency}-total`, cells: ["Total", formatMinor(row.totalSpentMinor, row.currency), `income ${formatMinor(row.totalIncomeMinor, row.currency)}`, source(row)] },
      ...row.byCategory.map((category) => ({
        key: `${row.currency}-${category.category}`,
        cells: [category.category, formatMinor(category.spentMinor, row.currency), `${category.transactionCount} transaction(s)`, source(row)],
      })),
    ]);
  }
  if (report.kind === "subscriptions") {
    return report.rows.map((row) => ({
      key: `${row.accountId}-${row.merchant}`,
      cells: [row.merchant, formatMinor(row.amountMinor, row.currency), `${row.cadence}, next ${row.nextExpectedDate}`, source(row)],
    }));
  }
  if (report.kind === "upcoming") {
    return report.rows.map((row) => ({
      key: `${row.accountId}-${row.merchant}-${row.expectedDate}`,
      cells: [row.merchant, formatMinor(row.amountMinor, row.currency), `expected ${row.expectedDate} (projection)`, source(row)],
    }));
  }
  return report.rows.map((row) => ({
    key: row.goalId,
    cells: [
      row.name,
      row.savedMinor === null ? "no closing balance yet" : formatMinor(row.savedMinor, row.currency),
      `target ${formatMinor(row.targetMinor, row.currency)}${row.percent === null ? "" : ` (${row.percent}%)`}`,
      source(row),
    ],
  }));
}

export function FinanceDashboardDialog({ target, onClose }: { target: ProjectAuthoringTarget; onClose: () => void }) {
  const service: IFinanceService | null = useOptionalBaseWorkspaceServices()?.financeService ?? null;
  const platform = useOptionalPlatform();
  const [overview, setOverview] = useState<FinanceOverview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [confirmDisconnect, setConfirmDisconnect] = useState<string | null>(null);
  const [statement, setStatement] = useState({ connectionId: "", filePath: "", accountId: "", currency: "", statementDate: "" });
  const [goal, setGoal] = useState({ connectionId: "", name: "", accountId: "", currency: "", target: "" });
  const [kind, setKind] = useState<FinanceReportKind>("spending");
  const [scope, setScope] = useState("");
  const [temporary, setTemporary] = useState(true);
  const [result, setResult] = useState<FinanceReportResult | null>(null);

  const run = useCallback(
    async <T,>(action: () => Promise<T>): Promise<T | null> => {
      setBusy(true);
      setError(null);
      try {
        return await action();
      } catch (actionError) {
        setError(errorText(actionError));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (!service) return;
    let live = true;
    service
      .getOverview()
      .then((next) => {
        if (live) setOverview(next);
      })
      .catch((loadError: unknown) => {
        if (live) setError(errorText(loadError));
      });
    return () => {
      live = false;
    };
  }, [service]);

  const connections = overview?.connections ?? [];
  const firstConnection = connections[0]?.id ?? "";
  const statementConnection = statement.connectionId || firstConnection;
  const goalConnection = goal.connectionId || firstConnection;

  const chooseStatement = async () => {
    const path = await platform?.selectFile().catch(() => null);
    if (path) setStatement((value) => ({ ...value, filePath: path }));
  };

  const summarize = () => {
    if (!result) return;
    const started = requestStartSuggestedTask({
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      prompt: result.summaryPrompt,
      temporary: true,
    });
    if (started) onClose();
    else setError("A temporary chat could not be started from here.");
  };

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto" data-testid="finance-dashboard">
        <DialogHeader>
          <DialogTitle>Finances</DialogTitle>
          <DialogDescription>
            Statement files you choose, read on this computer. Nothing is fetched from a bank, and nothing here can pay, transfer or trade.
          </DialogDescription>
        </DialogHeader>
        {!service ? <p className="text-ui-sm text-foreground-subtle">Finances are available in a local window only.</p> : null}

        <section className="flex flex-col gap-2" aria-label="Connections">
          <h3 className="text-ui-sm font-medium">Connections</h3>
          {connections.length === 0 ? <p className="text-ui-xs text-foreground-subtle" data-testid="finance-no-connections">No connections yet.</p> : null}
          {connections.map((connection) => {
            const imports = overview?.imports.filter((item) => item.connectionId === connection.id) ?? [];
            return (
              <div key={connection.id} className="flex flex-wrap items-center gap-2 text-ui-sm" data-testid="finance-connection">
                <span className="font-medium">{connection.label}</span>
                <Badge variant="secondary">read-only</Badge>
                <span className="text-ui-xs text-foreground-subtle">
                  {imports.length} statement(s){imports.map((item) => ` · ${item.accountId} ${item.currency} ${item.statementDate}`).join("")}
                </span>
                {confirmDisconnect === connection.id ? (
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={busy}
                    data-testid="finance-disconnect-confirm"
                    onClick={() =>
                      void run(async () => {
                        const done = await service!.disconnect({ connectionId: connection.id });
                        setOverview(done.overview);
                        setResult(null);
                        setConfirmDisconnect(null);
                        setNotice(`Disconnected ${connection.label}: removed ${done.removed.transactions} transaction(s), ${done.removed.imports} statement(s), ${done.removed.goals} goal(s) and ${done.removed.reports} stored report(s).`);
                      })
                    }
                  >
                    Delete everything from this connection
                  </Button>
                ) : (
                  <Button size="sm" variant="ghost" disabled={busy} data-testid="finance-disconnect" onClick={() => setConfirmDisconnect(connection.id)}>
                    Disconnect…
                  </Button>
                )}
              </div>
            );
          })}
          <div className="flex gap-2">
            <Input aria-label="Connection name" placeholder="Connection name, for example Checking" value={label} onChange={(event) => setLabel(event.target.value)} data-testid="finance-connection-label" />
            <Button
              size="sm"
              disabled={busy || !service || !label.trim()}
              data-testid="finance-connect"
              onClick={() =>
                void run(async () => {
                  setOverview(await service!.connect({ label }));
                  setLabel("");
                })
              }
            >
              Add connection
            </Button>
          </div>
        </section>

        {connections.length > 0 ? (
          <section className="flex flex-col gap-2" aria-label="Import a statement">
            <h3 className="text-ui-sm font-medium">Import a statement (.csv, .ofx, .qfx)</h3>
            <div className="flex flex-wrap gap-2">
              <Select value={toSelectValue(statementConnection)} onValueChange={(value) => setStatement((current) => ({ ...current, connectionId: fromSelectValue(value) }))}>
                <SelectTrigger aria-label="Connection for the statement" className="justify-between">
                  <SelectValue placeholder="Select a connection" />
                </SelectTrigger>
                <SelectContent>
                  {connections.map((connection) => (
                    <SelectItem key={connection.id} value={connection.id}>
                      {connection.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Input aria-label="Account" placeholder="Account" value={statement.accountId} onChange={(event) => setStatement((value) => ({ ...value, accountId: event.target.value }))} data-testid="finance-account" />
              <Input aria-label="Currency" placeholder="Currency (CSV)" value={statement.currency} onChange={(event) => setStatement((value) => ({ ...value, currency: event.target.value }))} data-testid="finance-currency" />
              <Input aria-label="Statement date" placeholder="Statement date (optional)" value={statement.statementDate} onChange={(event) => setStatement((value) => ({ ...value, statementDate: event.target.value }))} />
            </div>
            <div className="flex gap-2">
              <Input aria-label="Statement file" placeholder="Statement file" value={statement.filePath} onChange={(event) => setStatement((value) => ({ ...value, filePath: event.target.value }))} data-testid="finance-statement-path" />
              <Button size="sm" variant="outline" disabled={busy || !platform} onClick={() => void chooseStatement()}>
                Choose…
              </Button>
              <Button
                size="sm"
                disabled={busy || !statement.filePath.trim() || !statement.accountId.trim()}
                data-testid="finance-import"
                onClick={() =>
                  void run(async () => {
                    const done = await service!.importStatement({
                      connectionId: statementConnection,
                      filePath: statement.filePath.trim(),
                      accountId: statement.accountId.trim(),
                      ...(statement.currency.trim() ? { currency: statement.currency.trim() } : {}),
                      ...(statement.statementDate.trim() ? { statementDate: statement.statementDate.trim() } : {}),
                    });
                    setOverview(done.overview);
                    setNotice(`Imported ${done.record.accountId} ${done.record.currency} statement ${done.record.statementDate}: ${done.record.addedCount} added, ${done.record.duplicateCount} already known.`);
                    setStatement((value) => ({ ...value, filePath: "" }));
                  })
                }
              >
                Import
              </Button>
            </div>
          </section>
        ) : null}

        {connections.length > 0 ? (
          <section className="flex flex-col gap-2" aria-label="Goal">
            <h3 className="text-ui-sm font-medium">Savings goal</h3>
            <div className="flex flex-wrap gap-2">
              <Select value={toSelectValue(goalConnection)} onValueChange={(value) => setGoal((current) => ({ ...current, connectionId: fromSelectValue(value) }))}>
                <SelectTrigger aria-label="Connection for the goal" className="justify-between">
                  <SelectValue placeholder="Select a connection" />
                </SelectTrigger>
                <SelectContent>
                  {connections.map((connection) => (
                    <SelectItem key={connection.id} value={connection.id}>
                      {connection.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Input aria-label="Goal name" placeholder="Goal" value={goal.name} onChange={(event) => setGoal((value) => ({ ...value, name: event.target.value }))} />
              <Input aria-label="Goal account" placeholder="Account" value={goal.accountId} onChange={(event) => setGoal((value) => ({ ...value, accountId: event.target.value }))} />
              <Input aria-label="Goal currency" placeholder="Currency" value={goal.currency} onChange={(event) => setGoal((value) => ({ ...value, currency: event.target.value }))} />
              <Input aria-label="Goal target" placeholder="Target" value={goal.target} onChange={(event) => setGoal((value) => ({ ...value, target: event.target.value }))} />
              <Button
                size="sm"
                disabled={busy || !goal.name.trim() || !goal.accountId.trim() || !goal.currency.trim() || !goal.target.trim()}
                onClick={() =>
                  void run(async () => {
                    setOverview(await service!.setGoal({ ...goal, connectionId: goalConnection }));
                    setGoal((value) => ({ ...value, name: "", target: "" }));
                  })
                }
              >
                Save goal
              </Button>
            </div>
          </section>
        ) : null}

        {connections.length > 0 ? (
          <section className="flex flex-col gap-2" aria-label="Reports">
            <h3 className="text-ui-sm font-medium">Reports</h3>
            <div className="flex flex-wrap items-center gap-2">
              {(Object.keys(KIND_LABELS) as FinanceReportKind[]).map((value) => (
                <Button key={value} size="sm" variant={kind === value ? "default" : "outline"} data-testid={`finance-kind-${value}`} onClick={() => setKind(value)}>
                  {KIND_LABELS[value]}
                </Button>
              ))}
              <Select value={toSelectValue(scope)} onValueChange={(value) => setScope(fromSelectValue(value))}>
                <SelectTrigger aria-label="Report scope" className="justify-between">
                  <SelectValue placeholder="All connections" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={toSelectValue("")}>All connections</SelectItem>
                  {connections.map((connection) => (
                    <SelectItem key={connection.id} value={connection.id}>
                      {connection.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <label className="flex items-center gap-1 text-ui-xs">
                <input type="checkbox" checked={temporary} onChange={(event) => setTemporary(event.target.checked)} data-testid="finance-temporary" />
                Temporary (store nothing)
              </label>
              <Button
                size="sm"
                disabled={busy}
                data-testid="finance-run-report"
                onClick={() =>
                  void run(async () => {
                    const next = await service!.report({ kind, temporary, ...(scope ? { connectionId: scope } : {}) });
                    setResult(next);
                    if (!temporary) setOverview(await service!.getOverview());
                  })
                }
              >
                Show report
              </Button>
            </div>
            {result ? (
              <div className="flex flex-col gap-2" data-testid="finance-report">
                <p className="text-ui-xs text-foreground-subtle" data-testid="finance-report-storage">
                  {result.temporary ? "Temporary report: nothing was stored." : `Stored with this connection's reports (${overview?.storedReportCount ?? 0} stored).`}
                </p>
                {financeReportRows(result).length === 0 ? <p className="text-ui-sm">No data for this report yet.</p> : null}
                <table className="w-full text-ui-xs">
                  <tbody>
                    {financeReportRows(result).map((row) => (
                      <tr key={row.key} className="border-b border-border" data-testid="finance-report-row">
                        {row.cells.map((cell, index) => (
                          <td key={index} className={index === 3 ? "py-1 text-foreground-subtle" : "py-1 pr-2"}>
                            {cell}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className="flex gap-2">
                  <Button size="sm" variant="outline" disabled={busy} data-testid="finance-summarize" onClick={summarize}>
                    Summarize in a temporary chat
                  </Button>
                  <span className="self-center text-ui-xs text-foreground-subtle">Only the report text is sent to your selected model; the chat is not saved.</span>
                </div>
              </div>
            ) : null}
          </section>
        ) : null}

        {notice ? (
          <p className="text-ui-xs text-foreground-subtle" data-testid="finance-notice">
            {notice}
          </p>
        ) : null}
        {error ? (
          <p className="text-ui-sm text-destructive" role="alert" data-testid="finance-error">
            {error}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
