import { useState } from "react";
import { Check, Copy, Terminal } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

export type CodingToolId = "claude" | "codex" | "opencode" | "goose" | "hermes";

export interface CodingToolRecipe {
  id: CodingToolId;
  label: string;
  wireLabel: "Anthropic wire" | "OpenAI wire";
  description: string;
  command: string;
}

function shellEscape(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

export function buildCodingToolRecipe(
  tool: CodingToolId,
  origin: string,
  model?: string,
): CodingToolRecipe {
  const cleanOrigin = origin.replace(/\/+$/u, "");
  const selectedModel = model?.trim() || "<model-id>";
  const escapedOrigin = shellEscape(cleanOrigin);
  const escapedOpenAiBase = shellEscape(`${cleanOrigin}/v1`);
  const escapedModel = shellEscape(selectedModel);

  switch (tool) {
    case "claude":
      return {
        id: "claude",
        label: "Claude Code",
        wireLabel: "Anthropic wire",
        description: "Point Claude Code at Orvlet Engine's local Anthropic Messages endpoint.",
        command: [
          `ANTHROPIC_BASE_URL=${escapedOrigin}`,
          `ANTHROPIC_AUTH_TOKEN="$ORVLET_API_KEY"`,
          `ANTHROPIC_MODEL=${escapedModel}`,
          "claude",
        ].join(" \\\n  "),
      };
    case "codex":
      return {
        id: "codex",
        label: "Codex CLI",
        wireLabel: "OpenAI wire",
        description: "Run OpenAI Codex CLI against Orvlet Engine's OpenAI-compatible endpoint.",
        command: [
          `OPENAI_BASE_URL=${escapedOpenAiBase}`,
          `OPENAI_API_KEY="$ORVLET_API_KEY"`,
          `codex --model ${escapedModel}`,
        ].join(" \\\n  "),
      };
    case "opencode":
      return {
        id: "opencode",
        label: "OpenCode",
        wireLabel: "OpenAI wire",
        description: "Connect OpenCode to this Mac's local OpenAI-compatible model catalog.",
        command: [
          `OPENAI_BASE_URL=${escapedOpenAiBase}`,
          `OPENAI_API_KEY="$ORVLET_API_KEY"`,
          "opencode",
        ].join(" \\\n  "),
      };
    case "goose":
      return {
        id: "goose",
        label: "Goose",
        wireLabel: "OpenAI wire",
        description: "Start a Goose session backed by your loaded local model.",
        command: [
          `OPENAI_HOST=${escapedOrigin}`,
          `OPENAI_API_KEY="$ORVLET_API_KEY"`,
          "GOOSE_PROVIDER=openai",
          `GOOSE_MODEL=${escapedModel}`,
          "goose session",
        ].join(" \\\n  "),
      };
    case "hermes":
      return {
        id: "hermes",
        label: "Hermes",
        wireLabel: "OpenAI wire",
        description: "Route Hermes agent turns to Orvlet Engine without leaving this Mac.",
        command: [
          `OPENAI_BASE_URL=${escapedOpenAiBase}`,
          `OPENAI_API_KEY="$ORVLET_API_KEY"`,
          `OPENAI_MODEL=${escapedModel}`,
          "hermes",
        ].join(" \\\n  "),
      };
  }
}

export const CODING_TOOL_IDS: readonly CodingToolId[] = [
  "claude",
  "codex",
  "opencode",
  "goose",
  "hermes",
];

const PLACEHOLDER_ORIGIN = "http://127.0.0.1:<engine-port>";

export function CodingToolIntegrationsCard({
  origin,
  model,
  isRunning,
}: {
  origin?: string;
  model?: string;
  isRunning: boolean;
}) {
  const [selectedTool, setSelectedTool] = useState<CodingToolId>("claude");
  const [copiedTool, setCopiedTool] = useState<CodingToolId | null>(null);
  const recipe = buildCodingToolRecipe(selectedTool, origin ?? PLACEHOLDER_ORIGIN, model);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(recipe.command);
      setCopiedTool(recipe.id);
      window.setTimeout(() => {
        setCopiedTool((current) => (current === recipe.id ? null : current));
      }, 2000);
    } catch {
      // Clipboard may be unavailable in restricted contexts; ignore silently.
    }
  };

  return (
    <SettingsGroupCard>
      <div className="space-y-3 py-4" data-testid="engine-api-coding-tools">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <Terminal className="size-4 text-foreground-subtle" aria-hidden="true" />
              <p className="text-ui-base font-medium text-foreground">Coding tool integrations</p>
            </div>
            <p className="text-ui-sm text-foreground-subtle">
              Launch local coding CLIs against Orvlet Engine using your{" "}
              <code className="rounded bg-surface px-1 py-0.5 font-mono text-ui-xs">$ORVLET_API_KEY</code>{" "}
              environment variable.
            </p>
          </div>
          <span className="rounded-md border border-border bg-surface px-2 py-0.5 text-ui-xs font-medium text-foreground-subtle">
            {recipe.wireLabel}
          </span>
        </div>

        <Tabs value={selectedTool} onValueChange={(value) => setSelectedTool(value as CodingToolId)}>
          <TabsList
            aria-label="Coding tool"
            className="h-8 w-fit flex-wrap rounded-lg bg-surface p-0.5 [&_[role=tab]]:h-7 [&_[role=tab]]:flex-none [&_[role=tab]]:px-3"
          >
            {CODING_TOOL_IDS.map((id) => {
              const item = buildCodingToolRecipe(id, origin ?? PLACEHOLDER_ORIGIN, model);
              return (
                <TabsTrigger key={id} value={id}>
                  {item.label}
                </TabsTrigger>
              );
            })}
          </TabsList>
        </Tabs>

        <p className="text-ui-sm text-foreground-subtle">{recipe.description}</p>

        <pre
          aria-label={`${recipe.label} launch command`}
          className="max-h-60 overflow-auto rounded-lg border border-border bg-card p-3 font-mono text-ui-xs leading-relaxed text-foreground whitespace-pre-wrap break-words"
        >
          <code>{recipe.command}</code>
        </pre>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!isRunning || !origin?.trim() || !model?.trim()}
            onClick={() => void handleCopy()}
            data-testid="engine-api-copy-tool-command"
          >
            {copiedTool === recipe.id ? (
              <>
                <Check className="size-4" aria-hidden="true" /> Copied
              </>
            ) : (
              <>
                <Copy className="size-4" aria-hidden="true" /> Copy launch command
              </>
            )}
          </Button>
          {!isRunning || !origin?.trim() ? (
            <span className="text-ui-xs text-foreground-subtle">
              Start the Engine in Local models to fill in your live port and loaded model ID.
            </span>
          ) : !model?.trim() ? (
            <span className="text-ui-xs text-foreground-subtle">
              Install an OpenAI-compatible chat model to enable copying a live coding-tool command.
            </span>
          ) : null}
        </div>
      </div>
    </SettingsGroupCard>
  );
}
