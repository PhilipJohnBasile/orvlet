// Engine version, uptime and keep-alive line of the Local models engine card (row 2713).
import type { OrvletEngineStatus } from "@orvlet/shared/orvlet-engine";
import { formatEngineStatusLine } from "./engineRuntimeShared.js";

export function EngineStatusLine({ status, version }: { status: Pick<OrvletEngineStatus, "idleUnloadSeconds" | "uptimeSeconds">; version?: string | undefined }) {
  const text = formatEngineStatusLine(status, version);
  const parts = version ? text.split(version) : [text];
  return (
    <p className="text-ui-sm text-foreground-subtle" data-testid="engine-status-line">
      {version && parts.length === 2 ? (
        <>
          {parts[0]}
          <span className="font-mono text-foreground">{version}</span>
          {parts[1]}
        </>
      ) : (
        text
      )}
    </p>
  );
}
