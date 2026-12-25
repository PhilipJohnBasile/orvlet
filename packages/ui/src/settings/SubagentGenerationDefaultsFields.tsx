/**
 * The agent editor's generation defaults (specs/agent-profiles.md, "Generation defaults"): sampling
 * and output limits for this agent's requests, plus its speculation preference. Every field is
 * empty (inherit) unless the agent sets it; the placeholder says what it would inherit, including
 * the model family's temperature and top-p and the speculation mode the model's measured draft
 * acceptance supports.
 */
import { useEffect, useState } from "react";
import { chatProfileFor } from "@orvlet/shared";
import {
  adaptiveSpeculationDefault,
  AGENT_SPECULATION_MODES,
  type AgentGenerationDefaults,
  type AgentSpeculationMode,
} from "@orvlet/shared/agent-profiles";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";

const INHERIT = "inherit";

const SPECULATION_LABEL: Record<AgentSpeculationMode, string> = {
  auto: "Automatic (measured acceptance)",
  off: "Off",
  mtp: "MTP",
  dflash2: "DFlash2",
  dspark: "DSpark",
  self: "Self-speculation",
};

export function SubagentGenerationDefaultsFields({
  value,
  onChange,
  modelId,
  acceptance,
}: {
  value: AgentGenerationDefaults | undefined;
  onChange: (value: AgentGenerationDefaults | undefined) => void;
  modelId?: string;
  acceptance?: number | null;
}) {
  const family = modelId ? chatProfileFor(modelId) : undefined;
  const [text, setText] = useState({
    temperature: value?.temperature?.toString() ?? "",
    topP: value?.topP?.toString() ?? "",
    topK: value?.topK?.toString() ?? "",
    maxOutputTokens: value?.maxOutputTokens?.toString() ?? "",
  });
  useEffect(() => {
    setText({
      temperature: value?.temperature?.toString() ?? "",
      topP: value?.topP?.toString() ?? "",
      topK: value?.topK?.toString() ?? "",
      maxOutputTokens: value?.maxOutputTokens?.toString() ?? "",
    });
  }, [value?.temperature, value?.topP, value?.topK, value?.maxOutputTokens]);

  const updateNumber = (
    field: "temperature" | "topP" | "topK" | "maxOutputTokens",
    raw: string,
    valid: (number: number) => boolean,
  ) => {
    setText((current) => ({ ...current, [field]: raw }));
    const trimmed = raw.trim();
    if (trimmed === "") {
      const { [field]: _removed, ...rest } = value ?? {};
      onChange(Object.keys(rest).length > 0 ? rest : undefined);
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || !valid(parsed)) return;
    onChange({ ...value, [field]: field === "topK" || field === "maxOutputTokens" ? Math.round(parsed) : parsed });
  };

  const suggestion = adaptiveSpeculationDefault(acceptance);
  const acceptanceText =
    acceptance === null || acceptance === undefined || !Number.isFinite(acceptance)
      ? "No draft measurement for this model on this Mac yet."
      : `Measured draft acceptance ${Math.round(acceptance * 100)}% suggests ${SPECULATION_LABEL[suggestion]}.`;

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card px-3 py-2.5" data-testid="subagent-generation-defaults">
      <div className="min-w-0">
        <p className="text-ui-base font-medium text-foreground">Generation defaults</p>
        <p className="text-ui-caption text-foreground-subtle">
          Sampling and output limits for this agent's requests. Empty fields inherit the model's own default.
          Speculation is sent with every request: Off turns it off, Self-speculation asks for n-gram
          proposals, Automatic keeps the strategy the Orvlet Engine chose at load. These values never change permissions.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-ui-sm text-foreground-subtle">
          <span>Temperature</span>
          <Input
            size="lg"
            inputMode="decimal"
            placeholder={family ? `Inherit (${family.defaultTemperature ?? "model default"})` : "Inherit (model default)"}
            value={text.temperature}
            data-testid="subagent-generation-temperature"
            onChange={(event) => updateNumber("temperature", event.target.value, (number) => number >= 0 && number <= 2)}
          />
        </label>
        <label className="space-y-1 text-ui-sm text-foreground-subtle">
          <span>Top-p</span>
          <Input
            size="lg"
            inputMode="decimal"
            placeholder={family ? `Inherit (${family.defaultTopP ?? "model default"})` : "Inherit (model default)"}
            value={text.topP}
            data-testid="subagent-generation-top-p"
            onChange={(event) => updateNumber("topP", event.target.value, (number) => number >= 0 && number <= 1)}
          />
        </label>
        <label className="space-y-1 text-ui-sm text-foreground-subtle">
          <span>Top-k</span>
          <Input
            size="lg"
            inputMode="numeric"
            placeholder="Inherit (model default)"
            value={text.topK}
            data-testid="subagent-generation-top-k"
            onChange={(event) => updateNumber("topK", event.target.value, (number) => Number.isInteger(number) && number >= 0 && number <= 500)}
          />
        </label>
        <label className="space-y-1 text-ui-sm text-foreground-subtle">
          <span>Maximum output tokens</span>
          <Input
            size="lg"
            inputMode="numeric"
            placeholder="Inherit (model default)"
            value={text.maxOutputTokens}
            data-testid="subagent-generation-max-output"
            onChange={(event) =>
              updateNumber("maxOutputTokens", event.target.value, (number) => Number.isInteger(number) && number > 0)
            }
          />
        </label>
      </div>
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <label className="space-y-1 text-ui-sm text-foreground-subtle">
          <span>Speculation</span>
          <Select
            value={value?.speculation ?? INHERIT}
            onValueChange={(next) => {
              if (next === INHERIT) {
                const { speculation: _removed, ...rest } = value ?? {};
                onChange(Object.keys(rest).length > 0 ? rest : undefined);
              } else {
                onChange({ ...value, speculation: next as AgentSpeculationMode });
              }
            }}
          >
            <SelectTrigger size="lg" className="w-full" data-testid="subagent-generation-speculation">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={INHERIT}>Inherit (engine choice)</SelectItem>
              {AGENT_SPECULATION_MODES.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {SPECULATION_LABEL[mode]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <p className="text-ui-caption text-foreground-subtle" data-testid="subagent-generation-acceptance">
          {acceptanceText}
        </p>
      </div>
    </div>
  );
}
