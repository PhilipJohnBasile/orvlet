/**
 * Model library → Specialists (specs/specialist-workbench.md, rows 2727-2744). Quality gates for any
 * specialist assistant. Each tool runs a pure library on JSON the user
 * edits; the last input is remembered in this browser profile only. Nothing leaves the machine.
 */
import { useMemo, useState } from "react";
import { SPECIALIST_TOOLS, type SpecialistContext, type SpecialistGroup, type SpecialistTool } from "@orvlet/shared/specialist-workbench";
import { useConfiguredModelOptions } from "@/hooks/useConfiguredModelOptions.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const storageKey = (id: string) => `orvlet.specialists.${id}`;
const remembered = (tool: SpecialistTool): string => {
  try {
    return window.localStorage.getItem(storageKey(tool.id)) ?? tool.sample;
  } catch {
    return tool.sample;
  }
};

type RoutingEntries = NonNullable<Awaited<ReturnType<NonNullable<ReturnType<typeof usePlatform>["specialistRouting"]>>>>["entries"];

function ToolCard({ tool, context }: { tool: SpecialistTool; context: SpecialistContext }) {
  const platform = usePlatform();
  const [routingLog, setRoutingLog] = useState<RoutingEntries | null>(null);
  const [text, setText] = useState(() => remembered(tool));
  const [result, setResult] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    try {
      const output = await tool.run(JSON.parse(text), context);
      setResult(JSON.stringify(output, null, 2));
      setFailed(false);
      if (tool.id === "route" && platform.specialistRouting) {
        // Row 2741: one local log line per routed turn, shown below from the file.
        const turn = output as { path: string; intent?: string; latencyMs: number };
        const input = JSON.parse(text) as { text: string };
        const path = turn.path === "model" ? "model" : turn.path === "deterministic" ? "deterministic" : "model-timeout";
        await platform.specialistRouting({ action: "log", path, latencyMs: turn.latencyMs, query: input.text, intent: turn.intent });
        setRoutingLog((await platform.specialistRouting({ action: "read", limit: 10 })).entries);
      }
      try {
        window.localStorage.setItem(storageKey(tool.id), text);
      } catch {
        // Remembering the input is a convenience only.
      }
    } catch (error) {
      setResult(error instanceof Error ? error.message : String(error));
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 border-b border-border px-4 py-4 last:border-b-0" data-testid={`specialist-tool-${tool.id}`}>
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-ui-base font-medium text-foreground">{tool.title}</h3>
        <span className="shrink-0 text-ui-xs text-foreground-subtle">Row{tool.rows.length > 1 ? "s" : ""} {tool.rows.join(", ")}</span>
      </div>
      <p className="text-ui-sm text-foreground-subtle">{tool.help}</p>
      <Textarea
        aria-label={`${tool.title} input`}
        data-testid={`specialist-input-${tool.id}`}
        value={text}
        onChange={(event) => setText(event.target.value)}
        spellCheck={false}
        className="min-h-28 font-mono text-ui-xs"
      />
      <div className="flex gap-2">
        <Button size="sm" disabled={busy} onClick={() => void run()} data-testid={`specialist-run-${tool.id}`}>
          Run
        </Button>
        <Button size="sm" variant="ghost" onClick={() => { setText(tool.sample); setResult(null); }}>
          Reset
        </Button>
      </div>
      {routingLog ? (
        <pre data-testid="specialist-routing-log" className="max-h-48 overflow-auto rounded-md bg-surface p-3 font-mono text-ui-xs text-foreground">
          {routingLog.length === 0 ? "No routed turns logged yet." : routingLog.map((entry) => `${new Date(entry.ts).toISOString()}  ${entry.path}  ${entry.latencyMs} ms  ${entry.query}`).join("\n")}
        </pre>
      ) : null}
      {result !== null ? (
        <pre
          role={failed ? "alert" : undefined}
          data-testid={`specialist-result-${tool.id}`}
          className={`max-h-72 overflow-auto rounded-md bg-surface p-3 font-mono text-ui-xs ${failed ? "text-destructive" : "text-foreground"}`}
        >
          {result}
        </pre>
      ) : null}
    </div>
  );
}

function Group({ group, context }: { group: SpecialistGroup; context: SpecialistContext }) {
  return (
    <SettingsGroupCard>
      {SPECIALIST_TOOLS.filter((tool) => tool.group === group).map((tool) => (
        <ToolCard key={tool.id} tool={tool} context={context} />
      ))}
    </SettingsGroupCard>
  );
}

export function SpecialistsTab({ workspacePath = null, workspaceIdentity = null }: { workspacePath?: string | null; workspaceIdentity?: string | null } = {}) {
  const services = useOptionalServices();
  const { options: models } = useConfiguredModelOptions(workspacePath, null, workspaceIdentity);
  const [chosen, setChosen] = useState("");
  const selected = models.find((model) => model.id === chosen) ?? models[0];
  // The tools that consult a model (routing, extraction) use the user's configured model through the project's agent.
  const context = useMemo<SpecialistContext>(() => {
    const agent = services?.orvletAgentService;
    if (!agent || !workspacePath || !selected) return {};
    return {
      askModel: async (prompt) =>
        (await agent.generateWorkspaceText({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), selection: selected.selection, messages: [{ role: "user", content: prompt }], querySource: "specialist_workbench", maxOutputTokens: 1024, requestTimeoutMs: 120_000 })).text,
    };
  }, [services, workspacePath, workspaceIdentity, selected]);
  return (
    <div className="min-w-0 space-y-4">
      <p className="text-ui-sm text-foreground-subtle">
        Local quality checks for specialist assistants. Everything runs on this Mac from the JSON you edit; the
        limits and records are yours (samples are illustrative).
      </p>
      {models.length > 0 && workspacePath ? (
        <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
          Model for tools that consult one
          <Select value={selected?.id ?? ""} onValueChange={(nextValue) => setChosen(nextValue)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Specialist model" data-testid="specialist-model-select">
<SelectValue />
</SelectTrigger>
<SelectContent>
            {models.map((model) => (
              <SelectItem value={model.id} key={model.id}>{model.label}</SelectItem>
            ))}
          </SelectContent>
</Select>
        </label>
      ) : null}
      <Tabs defaultValue="gates" className="gap-4">
        <TabsList>
          <TabsTrigger value="gates" data-testid="specialists-tab-gates">Quality gates</TabsTrigger>
        </TabsList>
        <TabsContent value="gates"><Group group="gates" context={context} /></TabsContent>
      </Tabs>
    </div>
  );
}
