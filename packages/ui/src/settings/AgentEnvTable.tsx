// The per-agent environment table of a custom coding agent (row 3104, specs/external-agents.md "Per-agent environment values"): name and
// value rows. A row marked Sensitive keeps its value in the Host's credential store, is shown masked and is never written to the agent file;
// editing without typing a new value keeps the stored one.
import { Plus, Trash2 } from "lucide-react";
import type { ExternalAgentListItem } from "@orvlet/shared/external-agents";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";

export interface EnvRow {
  name: string;
  value: string;
  sensitive: boolean;
  /** A sensitive value is already stored: a blank value keeps it. */
  stored: boolean;
}

export function envRowsFromAgent(agent: Pick<ExternalAgentListItem, "envValues" | "sensitiveEnv">): EnvRow[] {
  return [
    ...Object.entries(agent.envValues ?? {}).map(([name, value]) => ({ name, value, sensitive: false, stored: false })),
    ...(agent.sensitiveEnv ?? []).map((name) => ({ name, value: "", sensitive: true, stored: true })),
  ];
}

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

/** What the Host saves: plain values for the file, the sensitive names, and the values typed this time (never returned or logged). */
export function envPayload(rows: readonly EnvRow[]): { envValues: Record<string, string>; sensitiveEnv: string[]; sensitiveEnvValues: Record<string, string>; error?: string } {
  const envValues: Record<string, string> = {};
  const sensitiveEnv: string[] = [];
  const sensitiveEnvValues: Record<string, string> = {};
  const seen = new Set<string>();
  for (const row of rows) {
    const name = row.name.trim();
    if (!name && !row.value) continue;
    if (!NAME_PATTERN.test(name)) return { envValues, sensitiveEnv, sensitiveEnvValues, error: `"${name}" is not an environment variable name.` };
    if (seen.has(name)) return { envValues, sensitiveEnv, sensitiveEnvValues, error: `${name} is listed twice.` };
    seen.add(name);
    if (row.sensitive) {
      sensitiveEnv.push(name);
      if (row.value) sensitiveEnvValues[name] = row.value;
    } else envValues[name] = row.value;
  }
  return { envValues, sensitiveEnv, sensitiveEnvValues };
}

export function AgentEnvTable({ rows, onChange, disabled }: { rows: EnvRow[]; onChange: (rows: EnvRow[]) => void; disabled?: boolean }) {
  const set = (index: number, patch: Partial<EnvRow>) => onChange(rows.map((row, at) => (at === index ? { ...row, ...patch } : row)));
  return (
    <div className="space-y-2" data-testid="settings-coding-agent-env-table">
      <span className="text-ui-sm text-foreground-subtle">Environment values for this agent only (name and value)</span>
      {rows.map((row, index) => (
        <div key={index} className="flex flex-wrap items-center gap-2" data-testid={`settings-coding-agent-env-row-${index}`} data-sensitive={row.sensitive ? "true" : "false"}>
          <Input aria-label="Variable name" className="w-48 font-mono" value={row.name} disabled={disabled} onChange={(event) => set(index, { name: event.target.value })} data-testid={`settings-coding-agent-env-name-${index}`} />
          <Input
            aria-label="Variable value"
            className="w-64"
            type={row.sensitive ? "password" : "text"}
            autoComplete="off"
            value={row.value}
            placeholder={row.sensitive && row.stored ? "Stored; leave blank to keep" : ""}
            disabled={disabled}
            onChange={(event) => set(index, { value: event.target.value })}
            data-testid={`settings-coding-agent-env-value-${index}`}
          />
          <label className="flex items-center gap-1 text-ui-sm">
            <input type="checkbox" checked={row.sensitive} disabled={disabled} onChange={(event) => set(index, { sensitive: event.target.checked, stored: event.target.checked ? row.stored : false })} data-testid={`settings-coding-agent-env-sensitive-${index}`} />
            Sensitive
          </label>
          <Button type="button" variant="ghost" size="sm" disabled={disabled} aria-label="Remove variable" onClick={() => onChange(rows.filter((_, at) => at !== index))} data-testid={`settings-coding-agent-env-remove-${index}`}>
            <Trash2 aria-hidden="true" />
          </Button>
        </div>
      ))}
      <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => onChange([...rows, { name: "", value: "", sensitive: false, stored: false }])} data-testid="settings-coding-agent-env-add">
        <Plus aria-hidden="true" />
        Add variable
      </Button>
    </div>
  );
}
