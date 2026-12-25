import { useCallback, useEffect, useRef, useState } from "react";
import { CopyIcon, Loader2Icon, RefreshCwIcon } from "lucide-react";
import {
  formatLastModelRequestJson,
  type LastModelRequestRecord,
} from "@orvlet/shared/last-model-request";
import { RequestDocuments } from "./RequestDocuments.js";
import { RequestSettings } from "./RequestSettings.js";
import { RequestWithheldTools } from "./RequestWithheldTools.js";
import { RequestCacheControls } from "./RequestCacheControls.js";
import { RequestRouting } from "./RequestRouting.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { useLastModelRequestStore, type LastModelRequestTarget } from "@/store/lastModelRequestStore.js";

type LoadState =
  | { status: "loading" }
  | { status: "done"; record: LastModelRequestRecord | null }
  | { status: "failed"; message: string }
  | { status: "unavailable" };

/** Plain-language purpose of a captured request. */
export function describeRequestPurpose(purpose: string): string {
  switch (purpose) {
    case "agent_step":
      return "Agent step";
    case "compaction":
      return "Context compaction";
    case "model_call":
      return "Model call";
    default:
      return purpose.replace(/_/gu, " ").replace(/^./u, (first) => first.toUpperCase());
  }
}

/** Summary lines shown above the JSON (also used by tests). */
export function summarizeLastModelRequest(record: LastModelRequestRecord): string[] {
  return [
    `${describeRequestPurpose(record.purpose)} · ${record.providerId}${record.modelId ? ` · ${record.modelId}` : ""}`,
    `${record.method} ${record.url}`,
    `Captured ${new Date(record.capturedAt).toLocaleString()}${record.bodyTruncated ? " · body shortened" : ""}`,
  ];
}

function useLastModelRequest(target: LastModelRequestTarget | null) {
  const { orvletAgentService } = useServices();
  const [loaded, setLoaded] = useState<{ target: LastModelRequestTarget | null; service: typeof orvletAgentService; state: LoadState }>();
  const versionRef = useRef(0);
  const load = useCallback(async () => {
    if (!target) return;
    const version = ++versionRef.current;
    const publish = (state: LoadState) => {
      if (versionRef.current === version) setLoaded({ target, service: orvletAgentService, state });
    };
    if (typeof orvletAgentService.readLastModelRequest !== "function") {
      publish({ status: "unavailable" });
      return;
    }
    publish({ status: "loading" });
    try {
      const result = await orvletAgentService.readLastModelRequest({
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity?.trim() ? { workspaceIdentity: target.workspaceIdentity.trim() } : {}),
        ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
        sessionId: target.taskId,
      });
      if (result.sessionId !== target.taskId) throw new Error("The request belongs to another task.");
      publish({ status: "done", record: result.request });
    } catch (error) {
      if (versionRef.current !== version) return;
      logger.warn("[request-inspector] could not read the last model request", error);
      publish({ status: "failed", message: error instanceof Error ? error.message : String(error) });
    }
  }, [orvletAgentService, target]);
  useEffect(() => {
    void load();
    return () => { versionRef.current++; };
  }, [load]);
  // Hide stale state during render, before effects run for a changed task or service owner.
  const state: LoadState = loaded?.target === target && loaded.service === orvletAgentService ? loaded.state : { status: "loading" };
  return { state, reload: load };
}

/**
 * "Last model request" (specs/request-inspector.md): the redacted request the task last sent to
 * its model, read from the agent's memory. Nothing is saved.
 */
export function LastModelRequestDialog({
  target,
  onOpenChange,
}: {
  target: LastModelRequestTarget | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { state, reload } = useLastModelRequest(target);
  const record = state.status === "done" ? state.record : null;
  const json = record ? formatLastModelRequestJson(record) : "";

  return (
    <Dialog open={target !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl" data-last-model-request-dialog="">
        <DialogHeader>
          <DialogTitle>Last model request</DialogTitle>
          <DialogDescription>
            Credentials are removed. The request is kept in the agent's memory only.
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={state.status === "loading" || state.status === "unavailable"}
            data-last-model-request-refresh=""
            onClick={() => void reload()}
          >
            {state.status === "loading" ? (
              <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
            )}
            {state.status === "failed" ? "Retry" : "Refresh"}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!record}
            data-last-model-request-copy=""
            onClick={() => {
              navigator.clipboard.writeText(json).then(
                () => toast("Request copied as JSON"),
                (error: unknown) => {
                  logger.warn("[request-inspector] copy failed", error);
                  toast("Could not copy the request", { variant: "warning" });
                },
              );
            }}
          >
            <CopyIcon data-icon="inline-start" aria-hidden="true" />
            Copy JSON
          </Button>
        </div>
        {state.status === "failed" ? (
          <p className="text-ui-base text-destructive" role="alert">
            The request could not be read: {state.message}
          </p>
        ) : null}
        {state.status === "unavailable" ? (
          <p className="text-ui-base text-foreground-subtle">This workspace's agent cannot show requests.</p>
        ) : null}
        {state.status === "done" && !record ? (
          <p className="text-ui-base text-foreground-subtle" data-last-model-request-empty="">
            No model request since the agent started.
          </p>
        ) : null}
        {record ? (
          <div className="min-w-0 space-y-2">
            <div className="space-y-0.5 text-ui-sm text-foreground-subtle" data-last-model-request-summary="">
              {summarizeLastModelRequest(record).map((line) => (
                <p key={line} className="break-all">
                  {line}
                </p>
              ))}
            </div>
            <RequestSettings report={record.requestControls} />
            <RequestWithheldTools withheld={record.withheldTools} />
            <RequestRouting routing={record.routing} />
            <RequestCacheControls controls={record.cacheControls} />
            <RequestDocuments documents={record.documents} />
            <pre
              className="max-h-[60vh] overflow-auto rounded-md border border-border bg-muted p-3 font-mono text-ui-sm text-foreground"
              data-last-model-request-json=""
            >
              {json}
            </pre>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/** The window's single dialog host; menus and `/request` open it through the store. */
export function LastModelRequestDialogHost() {
  const target = useLastModelRequestStore((state) => state.target);
  const close = useLastModelRequestStore((state) => state.close);
  return <LastModelRequestDialog target={target} onOpenChange={(open) => !open && close()} />;
}
