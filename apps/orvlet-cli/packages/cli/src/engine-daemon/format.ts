// Text output of the engine daemon commands (specs/persistent-provider-hosts.md, "Engine daemon from
// the command line"). Pure.
import type { OrvletEngineModel, OrvletEngineStatus } from "@orvlet/shared/orvlet-engine";
import type { ProviderHostControlInfo } from "@orvlet/shared/provider-host-control";

export function gigabytes(bytes: number): string {
  return bytes >= 1024 ** 3 || bytes === 0 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

function duration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

const PRESSURE = ["normal", "warning", "critical"] as const;

/** The loaded model as one line, like `ollama ps`. Pure. */
export function formatLoadedModel(status: OrvletEngineStatus): string {
  if (status.loadingModel) return `Loading ${status.loadingModel}…`;
  const model = status.model;
  if (!model) return "No model loaded.";
  const parts = [
    model.format.toUpperCase(),
    gigabytes(model.weightsBytes),
    `context ${model.contextTokens.toLocaleString("en-US")} tokens`,
    ...(model.kvBits ? [`${model.kvBits}-bit KV cache`] : []),
    model.supportsTools ? "tools" : "no tools",
  ];
  return `${model.name || model.id} (${parts.join(", ")})`;
}

/** The daemon and engine status as text lines. Pure. */
export function formatDaemonStatus(info: ProviderHostControlInfo, status: OrvletEngineStatus | undefined, now = Date.now()): string[] {
  const lines = [
    `Orvlet Engine daemon: running (keeper pid ${info.keeper.pid}, engine pid ${info.engine.pid}, 127.0.0.1:${info.engine.port}${info.engine.version ? `, version ${info.engine.version}` : ""})`,
    `Started by ${info.keeper.origin === "cli" ? "orvlet engine up" : "the Orvlet app (Keep running after Orvlet quits)"}${info.keeper.startedAt ? `, up ${duration(now - info.keeper.startedAt)}` : ""}; stops after ${info.keeper.idleMinutes} idle minutes without the app; Orvlet app attached: ${info.keeper.attached ? "yes" : "no"}`,
  ];
  if (!status) return lines;
  lines.push(`State: ${status.state}. Model: ${formatLoadedModel(status)}`);
  const memory = status.memory;
  const footprint = memory.processFootprintBytes ? `engine ${gigabytes(memory.processFootprintBytes)}, ` : "";
  lines.push(
    `Memory: ${footprint}reserved ${gigabytes(memory.reservedBytes)}, free ${gigabytes(memory.availableBytes)} of ${gigabytes(memory.physicalBytes)} (pressure ${PRESSURE[status.conditions.memoryPressure] ?? "unknown"})`,
  );
  lines.push(`Requests: ${status.requestsServed} served, ${status.requestsWaiting} waiting`);
  if (status.lastError) lines.push(`Last error: ${status.lastError}`);
  return lines;
}

export function modelLine(model: OrvletEngineModel, loadedId: string | undefined): string {
  const marks = [model.format.toUpperCase(), gigabytes(model.sizeBytes), ...(model.quantization ? [model.quantization] : []), model.kind];
  return `${model.id === loadedId ? "* " : "  "}${model.id}  (${marks.join(", ")})${model.kind === "unsupported" && model.readiness ? ` - ${model.readiness}` : ""}`;
}

/** One resident chat slot as the engine's `loadedModels` reports it. */
export interface ResidentSlot {
  id: string;
  name: string;
  format: string;
  alias?: string;
  sizeBytes: number;
  contextTokens?: number;
  selected: boolean;
  keepLoaded: boolean;
  idleUnloadSeconds: number;
  expiresAt?: number;
  busy: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The engine's `loadedModels` answer, or undefined when it is not that shape. Pure. */
export function parseResidentSlots(value: unknown): ResidentSlot[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const slots: ResidentSlot[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.format !== "string") return undefined;
    slots.push({
      id: raw.id,
      name: typeof raw.name === "string" ? raw.name : raw.id,
      format: raw.format,
      ...(typeof raw.alias === "string" ? { alias: raw.alias } : {}),
      sizeBytes: typeof raw.sizeBytes === "number" ? raw.sizeBytes : 0,
      ...(typeof raw.contextTokens === "number" ? { contextTokens: raw.contextTokens } : {}),
      selected: raw.selected === true,
      keepLoaded: raw.keepLoaded === true,
      idleUnloadSeconds: typeof raw.idleUnloadSeconds === "number" ? raw.idleUnloadSeconds : 0,
      ...(typeof raw.expiresAt === "number" ? { expiresAt: raw.expiresAt } : {}),
      busy: raw.busy === true,
    });
  }
  return slots;
}

function remaining(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  return whole < 60 ? `${whole}s` : duration(whole * 1000);
}

/** Every resident slot, one line each, like `ollama ps`. Pure. */
export function formatResidentSlots(slots: readonly ResidentSlot[], now = Date.now()): string {
  if (slots.length === 0) return "No model loaded.";
  return slots
    .map((slot) => {
      const residency = slot.keepLoaded
        ? "kept loaded"
        : slot.busy
          ? "busy"
          : slot.expiresAt !== undefined
            ? `unloads in ${remaining(slot.expiresAt - now / 1000)} (idle limit ${slot.idleUnloadSeconds} s)`
            : "no idle limit";
      const parts = [
        slot.format.toUpperCase(),
        gigabytes(slot.sizeBytes),
        ...(slot.contextTokens ? [`context ${slot.contextTokens.toLocaleString("en-US")} tokens`] : []),
        ...(slot.alias ? [`alias ${slot.alias}`] : []),
        residency,
      ];
      return `${slot.selected ? "* " : "  "}${slot.id}  (${parts.join(", ")})`;
    })
    .join("\n");
}

