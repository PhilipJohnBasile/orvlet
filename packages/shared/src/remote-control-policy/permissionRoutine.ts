import type { PermissionPresentation, PermissionRoutineStep } from "./permissionPresentationTypes.js";

/**
 * Prompts of SaveRoutine and RunRoutine (specs/routines.md, "The approval shows exactly what will
 * be written"): every step with its number and all its fields in full, kept values marked as saved
 * to a project file, withheld and refused steps with their reason, and the overwrite notice.
 */
export function isRoutineToolName(toolName: string | null | undefined): boolean {
  return toolName === "SaveRoutine" || toolName === "RunRoutine";
}

const STATUSES = new Set<PermissionRoutineStep["status"]>(["saved", "kept", "withheld", "refused"]);

function readSteps(value: unknown): PermissionRoutineStep[] {
  if (!Array.isArray(value)) return [];
  const steps: PermissionRoutineStep[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record["number"] !== "number" || typeof record["tool"] !== "string") continue;
    const status = STATUSES.has(record["status"] as PermissionRoutineStep["status"]) ? (record["status"] as PermissionRoutineStep["status"]) : "withheld";
    const fields = Array.isArray(record["fields"])
      ? (record["fields"] as unknown[]).flatMap((field) => {
          const item = field as { name?: unknown; value?: unknown } | null;
          return item && typeof item.name === "string" && typeof item.value === "string" ? [{ name: item.name, value: item.value }] : [];
        })
      : [];
    const literals = Array.isArray(record["literals"])
      ? (record["literals"] as unknown[]).flatMap((literal) => {
          const item = literal as { status?: unknown; text?: unknown } | null;
          return item && typeof item.text === "string" && (item.status === "kept" || item.status === "redacted" || item.status === "withheld")
            ? [{ status: item.status as "kept" | "redacted" | "withheld", text: item.text }]
            : [];
        })
      : [];
    steps.push({
      ...(literals.length > 0 ? { literals } : {}),
      number: record["number"],
      ...(typeof record["recorded_step"] === "number" ? { recordedStep: record["recorded_step"] } : {}),
      tool: record["tool"],
      fields,
      status,
      ...(typeof record["reason"] === "string" ? { reason: record["reason"] } : {}),
    });
  }
  return steps;
}

export function describeRoutineRequest(toolName: string, input: Record<string, unknown> | null): PermissionPresentation {
  const save = toolName === "SaveRoutine";
  const name = typeof input?.["name"] === "string" ? input["name"] : "";
  const steps = readSteps(input?.["step_details"]);
  return {
    category: "routine",
    action: { id: save ? "permission.action.saveRoutine" : "permission.action.runRoutine", values: { name } },
    title: { id: save ? "permission.title.saveRoutine" : "permission.title.runRoutine", values: { name } },
    risk: { id: save ? "permission.risk.saveRoutine" : "permission.risk.runRoutine" },
    targets: [],
    routine: {
      mode: save ? "save" : "run",
      name,
      overwrites: save && input?.["overwrites"] === true,
      steps,
    },
  };
}
