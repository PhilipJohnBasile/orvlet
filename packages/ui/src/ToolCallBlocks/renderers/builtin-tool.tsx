import { ShieldCheck, Wrench } from "lucide-react";
import { FallbackToolCallBlock } from "./fallback.js";
import { formatMcpProgressLabel, readMcpToolProgress } from "./mcpProgress.js";
import {
  builtinToolLabel,
  readBuiltinToolName,
  readBuiltinToolSummary,
  readSecurityScanSummary,
  readSecurityComparison,
} from "./builtin-tool-summary.js";
import type { ToolCallBlockRenderContext } from "../shared.js";

export function BuiltinToolCallBlock(context: ToolCallBlockRenderContext) {
  const { toolCall } = context.toolCallNode;
  const name = readBuiltinToolName(toolCall.toolName ?? toolCall.kind);
  if (!name) return <FallbackToolCallBlock {...context} />;
  const security = name.startsWith("security_");
  const output = typeof toolCall.output === "string" ? toolCall.output : undefined;
  const progress = name === "csvfanout" && context.isRunning ? readMcpToolProgress(toolCall.raw) : undefined;
  const summary = progress
    ? formatMcpProgressLabel(progress)
    : readBuiltinToolSummary(name, toolCall.input, toolCall.status === "failed" ? undefined : output);
  const scan = name === "security_scan" && output ? readSecurityScanSummary(output) : undefined;
  const comparison = name === "security_compare" && output ? readSecurityComparison(output) : undefined;
  const Icon = security ? ShieldCheck : Wrench;
  return (
    <FallbackToolCallBlock
      {...context}
      iconOverride={<Icon className="size-4 shrink-0 text-foreground-subtle" />}
      kindLabelOverride={context.kindLabelOverride ?? builtinToolLabel(name)}
      primaryTextOverride={summary?.slice(0, 320)}
      detailPrefix={scan ? <SecurityScanDetails scan={scan} /> : comparison ? (
        <SecurityComparisonDetails comparison={comparison} />
      ) : undefined}
    />
  );
}

function SecurityScanDetails({ scan }: { scan: ReturnType<typeof readSecurityScanSummary> }) {
  if (!scan.counts && !scan.baseline && scan.findings.length === 0) return null;
  return (
    <section aria-label="Security scan findings" className="space-y-2 px-3 py-2 text-ui-sm">
      {scan.counts ? (
        <dl className="flex flex-wrap gap-x-4 gap-y-1 text-foreground-subtle">
          {Object.entries(scan.counts).map(([severity, count]) => (
            <div key={severity} className="flex flex-row-reverse gap-1">
              <dt className="capitalize">{severity}</dt>
              <dd className="font-medium tabular-nums text-foreground">{count}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <ul className="divide-y divide-border">
        {scan.findings.map((finding, index) => (
          <li key={`${finding.location}:${finding.fingerprint}:${index}`} className="space-y-0.5 py-1.5">
            <p className="break-words">{finding.message}</p>
            <p className="break-words text-foreground-subtle">
              <span className={finding.severity === "high" ? "capitalize text-warning" : "capitalize"}>{finding.severity}</span>
              {" · "}{finding.rule}{" · "}<code>{finding.location}</code>
            </p>
          </li>
        ))}
      </ul>
      {scan.baseline ? <p className="break-words text-foreground-subtle">{scan.baseline}</p> : null}
    </section>
  );
}

function SecurityComparisonDetails({ comparison }: { comparison: ReturnType<typeof readSecurityComparison> }) {
  return (
    <div className="space-y-2 px-3 py-2 text-ui-sm">
      {([
        ["Only in head", comparison.added],
        ["Only in base", comparison.removed],
      ] as const).filter(([, entries]) => entries.length > 0).map(([label, entries]) => (
        <section key={label} aria-label={label}>
          <h4 className="font-medium">{label}</h4>
          <ul className="space-y-1 text-foreground-subtle">
            {entries.map((entry, index) => <li key={`${entry}:${index}`} className="break-words">{entry}</li>)}
          </ul>
        </section>
      ))}
    </div>
  );
}
