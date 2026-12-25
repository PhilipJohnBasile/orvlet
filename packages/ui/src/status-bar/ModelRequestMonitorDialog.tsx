import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { formatLastModelRequestJson, type LastModelRequestRecord } from "@orvlet/shared/last-model-request";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { formatMs } from "@/developer-tools/requestTiming.js";
import { useServices } from "@/hooks/useServices.js";
import { useSessionDebug } from "@/hooks/useSessionDebug.js";
import { logger } from "@/logger.js";
import {
  describeQuerySource,
  describeRequestStatus,
  modelRequestRows,
  type ModelRequestRow,
} from "@/status-bar/statusBarModel.js";

export interface ModelRequestMonitorTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}

const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

type RequestBodyState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "done"; record: LastModelRequestRecord | null }
  | { status: "failed"; message: string };

function statusClass(row: ModelRequestRow): string {
  if (row.status === "failed") return "text-destructive";
  if (row.status === "running" || row.status === "retrying" || row.status === "stalled") return "text-foreground";
  return "text-foreground-subtle";
}

/** The rows of the monitor table; exported for tests. */
export function ModelRequestTable({
  rows,
  selectedId,
  onSelect,
}: {
  rows: readonly ModelRequestRow[];
  selectedId: string | null;
  onSelect: (requestId: string) => void;
}) {
  if (rows.length === 0) {
    return (
      <div className="rounded-md border border-border px-3 py-4 text-center text-ui-base text-foreground-subtle">
        No model request since the agent started.
      </div>
    );
  }
  return (
    <div className="max-h-[40vh] overflow-auto rounded-md border border-border">
      <table className="w-full min-w-[44rem] border-collapse text-ui-xs">
        <thead className="sticky top-0 bg-background text-foreground-subtle">
          <tr className="border-b border-border">
            <th className="px-2 py-1.5 text-left font-medium">Status</th>
            <th className="px-2 py-1.5 text-left font-medium">Purpose</th>
            <th className="px-2 py-1.5 text-left font-medium">Model</th>
            <th className="px-2 py-1.5 text-right font-medium">Attempt</th>
            <th className="px-2 py-1.5 text-right font-medium">HTTP</th>
            <th className="px-2 py-1.5 text-right font-medium">Duration</th>
            <th className="px-2 py-1.5 text-right font-medium">First token</th>
            <th className="px-2 py-1.5 text-right font-medium">Tokens in / out</th>
            <th className="px-2 py-1.5 text-right font-medium">tok/s</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={row.requestId}
              className={`cursor-default border-b border-border last:border-b-0 ${selectedId === row.requestId ? "bg-surface" : ""}`}
              data-model-request={row.requestId}
              data-model-request-status={row.status}
              onClick={() => onSelect(row.requestId)}
            >
              <td className={`px-2 py-1.5 font-medium ${statusClass(row)}`}>{describeRequestStatus(row.status)}</td>
              <td className="px-2 py-1.5 text-foreground">{describeQuerySource(row.purpose)}</td>
              <td className="max-w-[12rem] truncate px-2 py-1.5 font-mono text-foreground" title={row.modelId}>
                {row.modelId ?? "—"}
              </td>
              <td className="px-2 py-1.5 text-right font-mono text-foreground">
                {row.attempt !== undefined
                  ? `${row.attempt}/${row.maxAttempts === 0 ? "∞" : (row.maxAttempts ?? "?")}`
                  : "—"}
              </td>
              <td className="px-2 py-1.5 text-right font-mono text-foreground">{row.statusCode ?? "—"}</td>
              <td className="px-2 py-1.5 text-right font-mono text-foreground">{formatMs(row.durationMs)}</td>
              <td className="px-2 py-1.5 text-right font-mono text-foreground">{formatMs(row.firstTokenMs)}</td>
              <td className="px-2 py-1.5 text-right font-mono text-foreground">
                {row.inputTokens !== undefined || row.outputTokens !== undefined
                  ? `${row.inputTokens !== undefined ? integer.format(row.inputTokens) : "—"} / ${row.outputTokens !== undefined ? integer.format(row.outputTokens) : "—"}`
                  : "—"}
              </td>
              <td className="px-2 py-1.5 text-right font-mono text-foreground">
                {row.tokensPerSecond !== undefined ? row.tokensPerSecond.toFixed(1) : "—"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Every model request of the open task (specs/status-bar.md), read from the agent's memory once a
 * second while open. Selecting one shows it as sent, when the agent still keeps it.
 */
export function ModelRequestMonitorDialog({
  target,
  title,
  onOpenChange,
}: {
  target: ModelRequestMonitorTarget | null;
  title?: string;
  onOpenChange: (open: boolean) => void;
}) {
  const { orvletAgentService } = useServices();
  const debug = useSessionDebug({
    workspacePath: target?.workspacePath ?? "",
    workspaceIdentity: target?.workspaceIdentity,
    taskId: target?.taskId ?? null,
    enabled: target !== null,
  });
  const rows = useMemo(() => modelRequestRows(debug), [debug]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [body, setBody] = useState<RequestBodyState>({ status: "idle" });
  const versionRef = useRef(0);
  const selected = rows.find((row) => row.requestId === selectedId) ?? null;

  useEffect(() => {
    setSelectedId(null);
    setBody({ status: "idle" });
  }, [target?.taskId]);

  const showRequest = async (requestId: string) => {
    if (!target || typeof orvletAgentService.readLastModelRequest !== "function") {
      setBody({ status: "failed", message: "This workspace's agent cannot show requests." });
      return;
    }
    const version = ++versionRef.current;
    setBody({ status: "loading" });
    try {
      const result = await orvletAgentService.readLastModelRequest({
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
        sessionId: target.taskId,
        requestId,
      });
      if (versionRef.current === version) setBody({ status: "done", record: result.request });
    } catch (error) {
      logger.warn("[request-monitor] reading a request failed", error);
      if (versionRef.current === version) {
        setBody({ status: "failed", message: error instanceof Error ? error.message : String(error) });
      }
    }
  };

  return (
    <Dialog open={target !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl" data-model-request-monitor="">
        <DialogHeader>
          <DialogTitle>Model requests{title ? ` — ${title}` : ""}</DialogTitle>
          <DialogDescription>
            Every model request of this task since the agent started, from the agent's memory. Credentials are removed;
            nothing is saved or sent.
          </DialogDescription>
        </DialogHeader>
        {debug.error ? <p className="text-ui-sm text-foreground-subtle">The agent's request list could not be read.</p> : null}
        <ModelRequestTable
          rows={rows}
          selectedId={selectedId}
          onSelect={(requestId) => {
            versionRef.current += 1;
            setSelectedId(requestId);
            setBody({ status: "idle" });
          }}
        />
        {selected ? (
          <div className="min-w-0 space-y-2 text-ui-sm" data-model-request-detail={selected.requestId}>
            <div className="space-y-0.5 text-foreground-subtle">
              <p className="break-all font-mono">{selected.requestId}</p>
              <p className="break-all">
                {[selected.providerId, selected.modelId, selected.baseURL].filter(Boolean).join(" · ")}
              </p>
              {selected.message ? <p className="break-words text-foreground">{selected.message}</p> : null}
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={body.status === "loading"}
                data-model-request-show=""
                onClick={() => void showRequest(selected.requestId)}
              >
                {body.status === "loading" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
                Show request
              </Button>
            </div>
            {body.status === "failed" ? <p className="text-destructive">{body.message}</p> : null}
            {body.status === "done" && !body.record ? (
              <p className="text-foreground-subtle">This request is no longer in the agent's memory.</p>
            ) : null}
            {body.status === "done" && body.record ? (
              <pre className="max-h-[36vh] overflow-auto rounded-md border border-border bg-surface p-3 font-mono text-ui-xs text-foreground">
                {formatLastModelRequestJson(body.record)}
              </pre>
            ) : null}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
