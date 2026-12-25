// The Settings → Sidecars form model (specs/sidecars.md): text fields to a validated definition.
import { sidecarDefinitionSchema, type SidecarDefinition } from "@orvlet/shared";

export interface SidecarFormState {
  id: string;
  name: string;
  command: string;
  /** One argument per line. */
  args: string;
  cwd: string;
  /** `NAME=value` per line. */
  env: string;
  enabled: boolean;
  kind: "service" | "scheduled";
  restart: "on-failure" | "always" | "never";
  schedule: string;
}

export function newSidecarForm(id: string): SidecarFormState {
  return { id, name: "", command: "", args: "", cwd: "", env: "", enabled: true, kind: "service", restart: "on-failure", schedule: "0 9 * * 1-5" };
}

export function sidecarToForm(definition: SidecarDefinition): SidecarFormState {
  return {
    id: definition.id,
    name: definition.name,
    command: definition.command,
    args: definition.args.join("\n"),
    cwd: definition.cwd ?? "",
    env: Object.entries(definition.env)
      .map(([name, value]) => `${name}=${value}`)
      .join("\n"),
    enabled: definition.enabled,
    kind: definition.kind,
    restart: definition.restart,
    schedule: definition.schedule ?? "0 9 * * 1-5",
  };
}

export function sidecarFormToDefinition(form: SidecarFormState): { ok: true; definition: SidecarDefinition } | { ok: false; message: string } {
  const env: Record<string, string> = {};
  for (const line of form.env.split("\n")) {
    if (!line.trim()) continue;
    const equals = line.indexOf("=");
    if (equals <= 0) return { ok: false, message: `Environment lines are NAME=value: “${line.trim().slice(0, 40)}”.` };
    env[line.slice(0, equals).trim()] = line.slice(equals + 1);
  }
  const candidate = {
    id: form.id,
    name: form.name.trim(),
    command: form.command.trim(),
    args: form.args.split("\n").filter((line) => line.length > 0),
    ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}),
    env,
    enabled: form.enabled,
    kind: form.kind,
    restart: form.restart,
    ...(form.kind === "scheduled" ? { schedule: form.schedule.trim() } : {}),
  };
  const parsed = sidecarDefinitionSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path[0];
    const label =
      field === "name" ? "Name" : field === "command" ? "Program" : field === "cwd" ? "Working folder" : field === "env" ? "Environment" : field === "schedule" ? "Schedule" : field === "args" ? "Arguments" : "Sidecar";
    return { ok: false, message: `${label}: ${issue?.message ?? "not valid"}` };
  }
  return { ok: true, definition: parsed.data };
}
