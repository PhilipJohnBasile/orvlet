/**
 * Settings → Model library → Engine → Recent requests → Flow: one served request as the engine
 * measured it (specs/orvlet-engine-request-flow-row-1591.md). Summary values, a waterfall of the
 * request's spans and measured passes, the model stages of the measured passes, the span table and
 * Export evidence. A value the engine did not report says so with its reason. Reads once on open;
 * never polls and never starts the engine.
 */
import { useEffect, useState, type ReactNode } from "react";
import { DownloadIcon, Loader2Icon, XIcon } from "lucide-react";
import type { OrvletEngineRequestFlow, OrvletEngineRequestFlowPass } from "@orvlet/shared";
import type { IProviderSettingsService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { formatRate } from "./engineMonitorShared.js";
import {
  decodeLanes,
  decodePass,
  flowExportFileName,
  flowExportText,
  formatFlowMs,
  formatStorageBytes,
  notReportedRows,
  promptStageTotals,
  stageRows,
  stageSpans,
  tableSpans,
  waterfallRows,
} from "./engineRequestFlow.js";

function Tile({ label, value, detail, testId }: { label: string; value: ReactNode; detail?: ReactNode; testId: string }) {
  return (
    <div className="rounded-sm border border-border p-2" data-testid={testId}>
      <p className="text-ui-xs text-foreground-subtle">{label}</p>
      <p className="text-ui-base font-medium text-foreground">{value}</p>
      {detail ? <p className="text-ui-xs text-foreground-subtle">{detail}</p> : null}
    </div>
  );
}

function NotReported({ reason }: { reason: string | undefined }) {
  return (
    <span className="text-foreground-subtle" title={reason}>
      not reported
    </span>
  );
}

function StageTable({ pass, title, testId }: { pass: OrvletEngineRequestFlowPass; title: string; testId: string }) {
  const rows = stageRows(pass);
  return (
    <div data-testid={testId}>
      <p className="mb-1 text-ui-sm font-medium text-foreground">
        {title} · {pass.tokens} {pass.tokens === 1 ? "token" : "tokens"}
        {pass.cacheOffset !== null && pass.cacheOffset !== undefined ? ` · ${pass.cacheOffset} tokens already in the KV cache` : ""}
        {" · "}
        {formatFlowMs(pass.durationMs)} measured
      </p>
      <table className="w-full text-left text-ui-sm">
        <caption className="sr-only">{title} stage times</caption>
        <thead className="text-foreground-subtle">
          <tr>
            <th scope="col" className="py-1 pr-3 font-normal">Stage</th>
            <th scope="col" className="py-1 pr-3 font-normal">Time</th>
            <th scope="col" className="py-1 pr-3 font-normal">Share</th>
            <th scope="col" className="py-1 font-normal">Boundaries</th>
          </tr>
        </thead>
        <tbody className="text-foreground">
          {rows.map((row) => (
            <tr key={row.stage} className="border-t border-border" data-testid="engine-request-flow-stage-row">
              <td className="py-1 pr-3">{row.label}</td>
              <td className="py-1 pr-3 font-mono whitespace-nowrap">{formatFlowMs(row.ms)}</td>
              <td className="py-1 pr-3 whitespace-nowrap">{Math.round(row.share * 100)}%</td>
              <td className="py-1 font-mono">{row.boundaries}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function EngineRequestFlowBody({ flow, onExport }: { flow: OrvletEngineRequestFlow; onExport?: () => void }) {
  const rows = waterfallRows(flow);
  const decode = decodePass(flow);
  const prompt = promptStageTotals(flow);
  const missing = notReportedRows(flow);
  const stages = flow.stages;
  const promptTokens = flow.tokens.prompt;
  return (
    <div className="space-y-4" data-testid="engine-request-flow">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        <Tile
          testId="engine-request-flow-ttft"
          label="Time to first token"
          value={flow.metrics.timeToFirstTokenMs != null ? formatFlowMs(flow.metrics.timeToFirstTokenMs) : <NotReported reason={flow.notReported.timeToFirstTokenMs} />}
        />
        <Tile
          testId="engine-request-flow-decode-rate"
          label="Decode"
          value={flow.metrics.decodeTokensPerSecond != null ? formatRate(flow.metrics.decodeTokensPerSecond) : <NotReported reason={flow.notReported.decodeTokensPerSecond} />}
        />
        <Tile
          testId="engine-request-flow-storage"
          label="Storage bytes read"
          value={flow.metrics.storageBytesRead != null ? formatStorageBytes(flow.metrics.storageBytesRead) : <NotReported reason={flow.notReported.storageBytesRead} />}
          detail={flow.metrics.storageBytesRead != null
            ? `engine process, admission to end${flow.metrics.storagePageIns != null ? ` · ${flow.metrics.storagePageIns} page-ins` : ""}${flow.overlapped ? " · overlapped another request" : ""}`
            : undefined}
        />
        <Tile
          testId="engine-request-flow-generated"
          label="Generated tokens"
          value={flow.tokens.generated ?? <NotReported reason="the completion reported no usage" />}
          detail={`${flow.tokens.outputUpdates} output updates`}
        />
        <Tile
          testId="engine-request-flow-prompt"
          label="Prompt tokens"
          value={promptTokens ?? <NotReported reason="the completion reported no usage" />}
          detail={promptTokens != null && flow.tokens.cachedPrompt != null ? `${flow.tokens.cachedPrompt} from the prompt cache` : undefined}
        />
      </div>

      <div>
        <p className="mb-1 text-ui-sm font-medium text-foreground">Waterfall</p>
        <div className="space-y-1" role="list" aria-label="Request waterfall" data-testid="engine-request-flow-waterfall">
          {rows.map((row) => (
            <div key={row.id} role="listitem" className="grid grid-cols-[minmax(0,12rem)_minmax(0,1fr)_5rem] items-center gap-2 text-ui-xs"
              data-testid="engine-request-flow-waterfall-row">
              <span className="truncate text-foreground" title={row.label}>{row.label}</span>
              <span className="relative h-3 rounded-sm bg-surface-hover">
                <span
                  className={`absolute top-0 h-3 min-w-px rounded-sm ${row.kind === "pass" ? "bg-icon-blue" : "bg-foreground-subtle"}`}
                  style={{ left: `${row.leftPercent}%`, width: `${row.widthPercent}%` }}
                />
              </span>
              <span className="text-right font-mono text-foreground-subtle">{formatFlowMs(row.durationMs)}</span>
            </div>
          ))}
        </div>
        <p className="mt-1 text-ui-xs text-foreground-subtle">
          Shared scale: 0 to {formatFlowMs(flow.durationMs)} from the moment the engine started reading the request.
        </p>
      </div>

      <div className="space-y-3">
        <p className="text-ui-sm font-medium text-foreground">Model stages</p>
        {stages && stages.passes.length > 0 ? (
          <>
            <p className="text-ui-xs text-foreground-subtle" data-testid="engine-request-flow-method">
              {stages.architecture} · {stages.layers} layers. {stages.method} Synchronizing after every stage makes a measured pass
              slower than an unmeasured one; the decode rate above is the request's own, unmeasured rate.
            </p>
            {decode ? (
              <>
                <StageTable pass={decode} title="Measured decode pass" testId="engine-request-flow-decode-stages" />
                <div className="space-y-1" role="list" aria-label="Decode pass stage lanes" data-testid="engine-request-flow-decode-lanes">
                  {decodeLanes(decode).map((lane) => (
                    <div key={lane.stage} role="listitem" className="grid grid-cols-[minmax(0,12rem)_minmax(0,1fr)_5rem] items-center gap-2 text-ui-xs">
                      <span className="truncate text-foreground">{lane.label}</span>
                      <span className="relative h-3 rounded-sm bg-surface-hover">
                        {lane.segments.map((segment, index) => (
                          <span
                            key={index}
                            className={`absolute top-0 h-3 min-w-px ${lane.fill}`}
                            style={{ left: `${segment.leftPercent}%`, width: `${segment.widthPercent}%` }}
                            title={`${lane.label}${segment.layer !== null ? `, layer ${segment.layer}` : ""}: ${formatFlowMs(segment.durationMs)}`}
                          />
                        ))}
                      </span>
                      <span className="text-right font-mono text-foreground-subtle">{formatFlowMs(lane.totalMs)}</span>
                    </div>
                  ))}
                </div>
              </>
            ) : null}
            {prompt ? <StageTable pass={prompt} title="Measured prompt passes (summed)" testId="engine-request-flow-prompt-stages" /> : null}
            {stages.expertCache ? (
              <p className="text-ui-xs text-foreground" data-testid="engine-request-flow-expert-cache">
                Expert cache: {stages.expertCache.hits} hits, {stages.expertCache.misses} misses,
                {" "}{formatStorageBytes(stages.expertCache.readBytes)} read, {stages.expertCache.evictions} evictions.
              </p>
            ) : null}
          </>
        ) : (
          <p className="text-ui-sm text-foreground-subtle" data-testid="engine-request-flow-stages-unavailable">
            Not reported: {stages?.unavailable ?? flow.notReported.stages ?? "the engine measured no model stages for this request"}.
          </p>
        )}
      </div>

      <details>
        <summary className="cursor-pointer text-ui-sm font-medium text-foreground">Span table</summary>
        <div className="mt-1 overflow-x-auto" tabIndex={0} role="region" aria-label="Span table">
          <table className="w-full text-left text-ui-sm" data-testid="engine-request-flow-span-table">
            <caption className="sr-only">Spans of this request, in start order</caption>
            <thead className="text-foreground-subtle">
              <tr>
                <th scope="col" className="py-1 pr-3 font-normal">Span</th>
                <th scope="col" className="py-1 pr-3 font-normal">Kind</th>
                <th scope="col" className="py-1 pr-3 font-normal">Start</th>
                <th scope="col" className="py-1 pr-3 font-normal">Duration</th>
                <th scope="col" className="py-1 font-normal">Tokens</th>
              </tr>
            </thead>
            <tbody className="text-foreground">
              {[...tableSpans(flow), ...stageSpans(flow)].map((span) => (
                <tr key={span.id} className="border-t border-border" data-testid="engine-request-flow-span-row">
                  <td className="py-1 pr-3">{span.name}</td>
                  <td className="py-1 pr-3 text-foreground-subtle">{span.kind}</td>
                  <td className="py-1 pr-3 font-mono whitespace-nowrap">{formatFlowMs(span.startMs)}</td>
                  <td className="py-1 pr-3 font-mono whitespace-nowrap">{formatFlowMs(span.durationMs)}</td>
                  <td className="py-1 font-mono">{span.tokens ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>

      {missing.length > 0 ? (
        <div data-testid="engine-request-flow-not-reported">
          <p className="text-ui-sm font-medium text-foreground">Not reported by the engine</p>
          <ul className="list-disc pl-5 text-ui-xs text-foreground-subtle">
            {missing.map((row) => (
              <li key={row.key}>{row.label}: {row.reason}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {onExport ? (
        <Button type="button" variant="outline" size="sm" onClick={onExport} data-testid="engine-request-flow-export">
          <DownloadIcon />
          Export evidence…
        </Button>
      ) : null}
    </div>
  );
}

/** Reads one request's flow from the running engine and shows it. */
export function EngineRequestFlowView({
  service, requestId, onClose,
}: { service: IProviderSettingsService; requestId: string; onClose: () => void }) {
  const platform = usePlatform();
  const [state, setState] = useState<{ id: string; flow?: OrvletEngineRequestFlow; error?: string }>();
  const [exportNote, setExportNote] = useState<string>();
  useEffect(() => {
    let live = true;
    void service.getOrvletEngineRequestFlow(requestId).then(
      (flow) => { if (live) setState({ id: requestId, flow }); },
      (error: unknown) => {
        logger.warn("[ModelLibrary] Reading a request flow failed", error);
        if (live) setState({ id: requestId, error: describe(error) });
      },
    );
    return () => { live = false; };
  }, [service, requestId]);
  const current = state?.id === requestId ? state : undefined;
  const flow = current?.flow;
  const save = async () => {
    if (!flow || !platform.saveFile) return;
    try {
      const data = new TextEncoder().encode(flowExportText(flow));
      const result = await platform.saveFile({
        data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
        suggestedName: flowExportFileName(flow),
      });
      if (result.canceled) return;
      if (!result.success) throw new Error(result.error ?? "save failed");
      setExportNote("Saved the request flow.");
    } catch (error) {
      logger.warn("[ModelLibrary] Exporting a request flow failed", error);
      setExportNote(`The request flow was not saved: ${describe(error)}`);
    }
  };
  return (
    <div className="mt-3 rounded-sm border border-border p-3" data-testid="engine-request-flow-panel">
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="text-ui-base font-medium text-foreground">
          Request flow{flow ? ` · ${flow.route}${flow.model ? ` · ${flow.model}` : ""}` : ""}
        </p>
        <Button type="button" variant="ghost" size="sm" onClick={onClose} aria-label="Close the request flow">
          <XIcon />
        </Button>
      </div>
      {current?.error ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="engine-request-flow-error">{current.error}</p>
      ) : flow ? (
        <EngineRequestFlowBody flow={flow} onExport={platform.saveFile ? () => void save() : undefined} />
      ) : (
        <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
          <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
          Reading the request flow…
        </p>
      )}
      {exportNote ? <p className="mt-2 text-ui-xs text-foreground-subtle" data-testid="engine-request-flow-export-note">{exportNote}</p> : null}
    </div>
  );
}
