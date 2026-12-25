import { useEffect, useState } from "react";
import {
  parseShellEnvironmentSetEntries,
  type ShellEnvironmentSetEntry,
} from "@orvlet/shared/shell-environment";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/** Local draft only; the existing sandbox access service accepts and persists a saved map. */
export function CommandSandboxEnvironmentSetRow({
  title,
  stored,
  disabled,
  testId,
  onSave,
}: {
  title: string;
  stored: Readonly<Record<string, string>>;
  disabled: boolean;
  testId: string;
  onSave: (values: Record<string, string>) => Promise<void>;
}) {
  const storedText = JSON.stringify(stored);
  const [entries, setEntries] = useState<ShellEnvironmentSetEntry[]>(() =>
    Object.entries(stored).map(([name, value]) => ({ name, value })),
  );
  useEffect(() => {
    const values = JSON.parse(storedText) as Record<string, string>;
    setEntries(Object.entries(values).map(([name, value]) => ({ name, value })));
  }, [storedText]);
  const parsed = parseShellEnvironmentSetEntries(entries);
  const dirty = Boolean(parsed.error) || JSON.stringify(parsed.values) !== storedText;
  const update = (index: number, field: "name" | "value", value: string) => {
    setEntries((current) =>
      current.map((entry, at) => (at === index ? { ...entry, [field]: value } : entry)),
    );
  };
  return (
    <SettingsRow
      label="Set variables"
      description="Literal values saved as plain text on this host. No shell or variable expansion. These override inherited values; per-command and MCP env values override these. Orvlet's runtime, encoding and network controls remain managed."
      control={
        <Button
          type="button"
          size="sm"
          data-testid={`${testId}-save`}
          disabled={disabled || !dirty || Boolean(parsed.error)}
          onClick={() => void onSave(parsed.values)}
        >
          Save
        </Button>
      }
      detail={
        <div className="max-w-[640px] space-y-3" data-testid={testId}>
          {entries.map((entry, index) => (
            <div key={index} className="space-y-2 rounded border border-border p-3">
              <div className="flex items-center gap-2">
                <Input
                  value={entry.name}
                  disabled={disabled}
                  aria-label={`${title} variable ${index + 1} name`}
                  placeholder="VARIABLE_NAME"
                  data-testid={`${testId}-name-${index}`}
                  onChange={(event) => update(index, "name", event.currentTarget.value)}
                  className="font-mono"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  aria-label={`${title} remove variable ${index + 1}`}
                  data-testid={`${testId}-remove-${index}`}
                  onClick={() => setEntries((current) => current.filter((_, at) => at !== index))}
                >
                  Remove
                </Button>
              </div>
              <Textarea
                value={entry.value}
                disabled={disabled}
                aria-label={`${title} variable ${index + 1} value`}
                placeholder="Literal value (may be empty)"
                data-testid={`${testId}-value-${index}`}
                onChange={(event) => update(index, "value", event.currentTarget.value)}
                className="font-mono"
              />
            </div>
          ))}
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid={`${testId}-add`}
            disabled={disabled || entries.length >= 100}
            onClick={() => setEntries((current) => [...current, { name: "", value: "" }])}
          >
            Add variable
          </Button>
          {parsed.error ? (
            <p role="alert" className="text-ui-sm text-foreground" data-testid={`${testId}-error`}>
              {parsed.error}
            </p>
          ) : null}
        </div>
      }
    />
  );
}
