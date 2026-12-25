import { useState } from "react";
import { Loader2Icon, PlayIcon } from "lucide-react";
import {
  ORVLET_ENGINE_EXAMPLE_ROUTES,
  orvletEngineExampleRequestSchema,
  type OrvletEngineExampleRequest,
  type OrvletEngineExampleResult,
} from "@orvlet/shared/orvlet-engine-api";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

const examples = [
  { value: "chat", label: "Chat completion", prompt: "Reply with a one-sentence confirmation that local inference works." },
  { value: "decisions", label: "Typed decision", prompt: "Does a square have four sides?" },
  { value: "systemone", label: "SystemOne", prompt: "Please summarize the key points from this meeting." },
  { value: "context", label: "Context admission", prompt: "" },
] as const;

export function EngineApiRequestBuilderCard({ models, preferredModel, onRun }: {
  models: readonly string[];
  preferredModel?: string;
  onRun: (request: OrvletEngineExampleRequest) => Promise<OrvletEngineExampleResult>;
}) {
  const [chosenModel, setChosenModel] = useState("");
  const model = models.find((id) => id === chosenModel)
    ?? models.find((id) => id === preferredModel) ?? models[0];
  const [operation, setOperation] = useState<OrvletEngineExampleRequest["operation"]>("chat");
  const [userPrompt, setUserPrompt] = useState<string>(examples[0].prompt);
  const [systemPrompt, setSystemPrompt] = useState("You are a concise local assistant.");
  const [temperature, setTemperature] = useState("0.2");
  const [maxTokens, setMaxTokens] = useState("128");
  const [contextTokens, setContextTokens] = useState("8192");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<OrvletEngineExampleResult | null>(null);

  const run = async () => {
    const body = operation === "chat"
      ? { system: systemPrompt.trim() || undefined, prompt: userPrompt, temperature: Number(temperature), maxTokens: Number(maxTokens) }
      : operation === "context" ? { requiredContextTokens: Number(contextTokens) } : { prompt: userPrompt };
    const request = orvletEngineExampleRequestSchema.safeParse({ operation, model, ...body });
    if (!request.success) {
      const issue = request.error.issues[0];
      setError(`${issue?.path.join(".") ?? "Request"} · ${issue?.message ?? "Check the request inputs."}`);
      return;
    }
    setRunning(true);
    setError("");
    setResult(null);
    try { setResult(await onRun(request.data)); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "The Engine request failed."); }
    finally { setRunning(false); }
  };

  return (
    <SettingsGroupCard>
      <div className="space-y-3 py-4" data-testid="engine-api-request-builder">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-ui-base font-medium text-foreground">Interactive request builder</p>
          <code className="shrink-0 text-ui-xs text-foreground-subtle">POST {ORVLET_ENGINE_EXAMPLE_ROUTES[operation]}</code>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Select value={operation} disabled={running} onValueChange={(value) => {
            const example = examples.find((entry) => entry.value === value);
            if (!example) return;
            setOperation(example.value); setUserPrompt(example.prompt); setResult(null); setError("");
          }}>
            <SelectTrigger className="w-44 shrink-0" aria-label="Request builder preset"><SelectValue /></SelectTrigger>
            <SelectContent>{examples.map((example) => <SelectItem key={example.value} value={example.value}>{example.label}</SelectItem>)}</SelectContent>
          </Select>
          {model ? (
            <Select value={model} onValueChange={setChosenModel} disabled={running}>
              <SelectTrigger className="min-w-0 flex-1 max-w-md font-mono text-ui-xs" title={model} aria-label="Request builder model"><SelectValue /></SelectTrigger>
              <SelectContent>{models.map((id) => <SelectItem key={id} value={id}>{id}</SelectItem>)}</SelectContent>
            </Select>
          ) : null}
        </div>

        {operation === "context" ? (
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Required context tokens
            <Input type="number" min={1} max={1048576} value={contextTokens} className="w-40"
              onChange={(event) => setContextTokens(event.target.value)} />
            The Engine may expand the selected model’s serving window to fit.
          </label>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {operation === "chat" ? (
              <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                System prompt
                <Textarea rows={2} maxLength={8192} value={systemPrompt} onChange={(event) => setSystemPrompt(event.target.value)} />
              </label>
            ) : null}
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              {operation === "decisions" ? "Yes/no question" : operation === "systemone" ? "State to evaluate" : "User prompt"}
              <Textarea rows={2} maxLength={8192} value={userPrompt} onChange={(event) => setUserPrompt(event.target.value)} />
            </label>
          </div>
        )}
        {operation === "chat" ? (
          <div className="flex flex-wrap items-end gap-3 text-ui-sm text-foreground-subtle">
            <label className="flex flex-col gap-1">Temperature
              <Input type="number" min={0} max={2} step={0.1} className="w-24" value={temperature} onChange={(event) => setTemperature(event.target.value)} />
            </label>
            <label className="flex flex-col gap-1">Max tokens
              <Input type="number" min={1} max={8192} className="w-28" value={maxTokens} onChange={(event) => setMaxTokens(event.target.value)} />
            </label>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <Button type="button" size="default" disabled={running || !model} data-testid="engine-api-test-request"
            onClick={() => void run()}>
            {running ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" /> : <PlayIcon className="size-3.5" aria-hidden="true" />}
            Test request
          </Button>
        </div>

        {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
        {result ? (
          <div className="space-y-2 rounded-lg border border-border bg-surface p-3" data-testid="engine-api-test-result">
            <p className="font-mono text-ui-sm text-foreground-subtle">
              Total {result.totalMs} ms
              {result.promptTokens !== undefined ? ` · ${result.promptTokens} in` : ""}
              {result.completionTokens !== undefined ? ` · ${result.completionTokens} out` : ""}
            </p>
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words text-ui-sm">{result.responseText}</pre>
          </div>
        ) : null}
      </div>
    </SettingsGroupCard>
  );
}
