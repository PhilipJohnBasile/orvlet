/**
 * `/doctor` → Local runtimes and This Mac (specs/context-and-doctor.md). Pure: the facts come through
 * the doctor ports (`@orvlet/shared/local-runtime-inspection`, `@orvlet/shared/doctor-hardware`).
 */
import type { LocalRuntimeInspection } from "./local-runtime-inspection.js";
import type { DoctorCheck, DoctorPorts, DoctorProvider } from "./session-doctor.js";

export interface DoctorHardwareFacts {
  readonly platform: string;
  readonly chip?: string;
  readonly memoryBytes: number;
  readonly appleSilicon?: boolean;
  readonly osVersion?: string;
  /** `kern.memorystatus_level`: percent of memory free as macOS sees it. */
  readonly memoryFreePercent?: number;
  readonly swapUsedBytes?: number;
  readonly lowPowerMode?: boolean;
}

const GIB = 1024 ** 3;
const SMALL_MEMORY_BYTES = 16 * GIB;
const LOW_FREE_PERCENT = 20;

function formatGiB(bytes: number): string {
  return `${Math.round(bytes / GIB)} GB`;
}

/** The Orvlet Engine's governor budget: physical memory less the larger of 4 GB and one eighth. Pure. */
export function engineMemoryBudgetBytes(memoryBytes: number): number {
  return Math.max(0, memoryBytes - Math.max(4 * GIB, memoryBytes / 8));
}

export function checkHardware(facts: DoctorHardwareFacts): DoctorCheck {
  const title = "This Mac";
  const parts = [
    facts.chip,
    `${formatGiB(facts.memoryBytes)} ${facts.appleSilicon ? "unified memory" : "memory"}`,
    facts.osVersion,
  ].filter(Boolean);
  if (facts.platform !== "darwin") {
    return { id: "hardware", title: "This computer", status: "info", detail: `${parts.join(", ")}.` };
  }
  const details = [
    `${parts.join(", ")}.`,
    `The Orvlet Engine may use up to ${formatGiB(engineMemoryBudgetBytes(facts.memoryBytes))} for models.`,
    facts.appleSilicon ? "GPU and CPU share this memory, so there is no GPU split to tune." : undefined,
    facts.memoryFreePercent !== undefined ? `${facts.memoryFreePercent}% of memory is free.` : undefined,
    facts.swapUsedBytes !== undefined ? (facts.swapUsedBytes > 0 ? `${formatGiB(facts.swapUsedBytes)} of swap in use.` : "No swap in use.") : undefined,
    facts.lowPowerMode ? "Low Power Mode is on." : undefined,
  ].filter(Boolean);
  const warnings: string[] = [];
  if (facts.appleSilicon === false) warnings.push("Local MLX models need Apple silicon");
  if (facts.memoryBytes < SMALL_MEMORY_BYTES) warnings.push("with less than 16 GB only small local models (about 4B parameters at 4 bits) fit");
  if ((facts.swapUsedBytes ?? 0) > 0 && facts.memoryFreePercent !== undefined && facts.memoryFreePercent < LOW_FREE_PERCENT) {
    warnings.push("memory is tight and macOS is swapping, so a large model will page and slow down");
  }
  if (facts.lowPowerMode) warnings.push("Low Power Mode slows generation");
  if (warnings.length === 0) return { id: "hardware", title, status: "ok", detail: details.join(" ") };
  return {
    id: "hardware",
    title,
    status: "warn",
    detail: `${details.join(" ")} ${warnings.map((warning) => warning[0]!.toUpperCase() + warning.slice(1)).join("; ")}.`,
    fix: "Choose models marked Fits in Settings → Model library, quit memory-heavy apps before loading a large model, and turn Low Power Mode off for full speed.",
  };
}

export function checkLocalRuntime(provider: DoctorProvider, inspection: LocalRuntimeInspection | undefined): DoctorCheck | undefined {
  // A server that does not answer at all is reported by the provider check.
  if (!inspection) return undefined;
  const where = provider.baseUrl ? ` at ${provider.baseUrl}` : "";
  const health =
    inspection.health === "ok"
      ? "healthy"
      : inspection.health === "loading"
        ? "loading a model"
        : inspection.health === "unhealthy"
          ? "not healthy"
          : "health not reported";
  const detail = [
    `${inspection.name}${inspection.version ? ` ${inspection.version}` : ""}${where}, ${health}.`,
    ...inspection.problems,
    ...inspection.notes,
  ].join(" ");
  return {
    id: `runtime:${provider.id}`,
    title: `Runtime of ${provider.name}`,
    status: inspection.problems.length > 0 ? "warn" : "ok",
    detail,
    ...(inspection.problems.length > 0
      ? { fix: inspection.fix ?? "Wait until the runtime has loaded its model, then run /doctor again." }
      : {}),
  };
}

/** One check per local provider whose server answers (specs/context-and-doctor.md). */
export async function checkLocalRuntimes(ports: DoctorPorts): Promise<DoctorCheck[]> {
  const inspect = ports.inspectRuntime;
  if (!inspect || !ports.listProviders) return [];
  const local = (await ports.listProviders()).filter((provider) => provider.local && provider.baseUrl);
  const checks = await Promise.all(
    local.map(async (provider) => {
      try {
        return checkLocalRuntime(provider, await inspect(provider));
      } catch (error) {
        return {
          id: `runtime:${provider.id}`,
          title: `Runtime of ${provider.name}`,
          status: "fail" as const,
          detail: `The check could not run: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }),
  );
  return checks.filter((check): check is DoctorCheck => check !== undefined);
}
