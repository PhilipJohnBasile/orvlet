import { useState } from "react";
import { Copy, ExternalLink, Eye, EyeOff, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { useServices } from "@/hooks/useServices.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { useEngineApi } from "./useEngineApi.js";
import { CodingToolIntegrationsCard } from "./CodingToolIntegrationsCard.js";
import { EngineFfiSnippets } from "./EngineFfiSnippets.js";
import { EngineApiRequestBuilderCard } from "./EngineApiRequestBuilderCard.js";
import { engineApiModels, engineApiOperations, engineApiSnippet, type EngineApiLanguage, type EngineApiOperation, type EngineApiWire } from "./engineApiSnippets.js";

const wireNames = { openai: "OpenAI", anthropic: "Anthropic", ollama: "Ollama" };
const operationNames: Record<EngineApiOperation, string> = {
  chat: "Chat",
  responses: "Responses",
  models: "Model catalog",
  embeddings: "Text embeddings",
  health: "Listener health",
};

export function EngineApiSection() {
  const { providerSettingsService } = useServices();
  const platform = usePlatform();
  const confirm = useConfirmDialog();
  const api = useEngineApi(providerSettingsService, platform);
  const [chosenWire, setWire] = useState<EngineApiWire>("openai");
  const [chosenOperation, setOperation] = useState<EngineApiOperation>("chat");
  const [chosenModel, setModel] = useState("");
  const [language, setLanguage] = useState<EngineApiLanguage>("curl");
  const view = api.view;
  const running = view?.process === "running" ? view : undefined;
  const wire = running?.protocols.includes(chosenWire) ? chosenWire : running?.protocols[0] ?? "openai";
  const operations = running ? engineApiOperations(running, wire) : [];
  const operation = operations.includes(chosenOperation) ? chosenOperation : operations[0] ?? "models";
  const models = running ? engineApiModels(running, operation, wire) : [];
  const model = models.some((item) => item.id === chosenModel) ? chosenModel : models[0]?.id;
  const chatModels = running ? engineApiModels(running, "chat", "openai") : [];
  const codingToolModel = chatModels.some((item) => item.id === chosenModel) ? chosenModel : chatModels[0]?.id;
  let snippet = "", snippetError = "";
  if (running) {
    try { snippet = engineApiSnippet(running, wire, operation, model, language); }
    catch (error) { snippetError = error instanceof Error ? error.message : String(error); }
  }

  return (
    <section className="space-y-3" aria-label="Engine API examples">
      <header className="-mt-4">
        <p className="max-w-[38rem] text-ui-base leading-6 text-foreground-subtle">
          Use this Mac's Orvlet Engine from your own scripts. This page reads the running Engine;
          opening it does not start a server or load a model.
        </p>
      </header>
      {api.error ? (
        <div role="alert" className="space-y-2 text-ui-sm text-destructive">
          <p>{api.error}</p>
          <Button type="button" size="sm" variant="outline" onClick={api.retry}>
            <RefreshCw className="size-4" aria-hidden="true" /> Retry
          </Button>
        </div>
      ) : !view ? <p role="status" className="text-ui-sm text-foreground-subtle">Reading Engine API status…</p> : null}
      {!running && view ? (
        <SettingsGroupCard>
          <div className="space-y-2 py-4">
            <p className="text-ui-base font-medium" role="status">Engine {view.process}</p>
            <p className="text-ui-sm text-foreground-subtle">
              {view.process !== "running" && view.detail ? view.detail : "Start the Engine or load a model in Local models to get a live endpoint."}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => setPendingSettingsSection("localModels")}>Open Local models</Button>
          </div>
        </SettingsGroupCard>
      ) : null}
      {running ? (
        <>
          <SettingsGroupCard>
            <div className="space-y-2.5 py-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="text-ui-base font-medium">Local endpoint</p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <p className="font-mono text-ui-sm" aria-label="Engine API endpoint">{running.origin}</p>
                    <Button type="button" variant="link" size="sm" className="h-auto p-0 text-ui-sm" onClick={() => void platform.openExternal(`${running.origin}/chat`)}>
                      Open browser chat
                      <ExternalLink className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </div>
                <span className="text-ui-xs text-foreground-subtle">
                  Engine <span className="font-mono text-foreground">{running.version}</span> · process generation{" "}
                  <span className="font-mono">{running.generation}</span>
                </span>
              </div>
              <p className="max-w-[38rem] text-ui-base leading-6 text-foreground-subtle">
                Authentication is required. Set{" "}
                <code className="rounded bg-surface px-1 py-0.5 font-mono text-ui-xs text-foreground">ORVLET_API_KEY</code>{" "}
                in your terminal using the key you explicitly copy below.
                Examples use an environment reference. The key changes on restart or rotation.
              </p>
              {api.secret ? <input aria-label="Revealed Engine API key" readOnly value={api.secret} className="w-full rounded border border-border bg-card px-2 py-1 font-mono text-ui-xs" /> : null}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" variant="outline" size="default" disabled={api.busy} onClick={() => api.secret ? api.hideKey() : void api.revealKey(false)}>
                    {api.secret ? <EyeOff className="size-4" aria-hidden="true" /> : <Eye className="size-4" aria-hidden="true" />}
                    {api.secret ? "Hide key" : "Reveal key"}
                  </Button>
                  <Button type="button" variant="outline" size="default" disabled={api.busy} onClick={() => void api.revealKey(true)}><Copy className="size-4" aria-hidden="true" /> Copy key</Button>
                  {api.copied ? <span role="status" className="text-ui-xs text-foreground-subtle">{api.copied}</span> : null}
                </div>
                <div className="flex flex-wrap items-center gap-2.5 border-l border-border pl-3">
                  <Button
                    type="button"
                    variant="outline"
                    size="default"
                    className="hover:border-destructive/60 hover:text-destructive"
                    disabled={api.busy}
                    onClick={async () => {
                      if (await confirm({
                        title: "Rotate loopback key?",
                        description: "The current key expires immediately. Update any local script or client that uses it.",
                        confirmLabel: "Rotate loopback key", cancelLabel: "Cancel",
                      })) await api.rotateKey(running.epoch);
                    }}
                  >
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    Rotate loopback key
                  </Button>
                  <span className="text-ui-xs text-foreground-subtle">Expires current key</span>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-sm">
                <span className="text-foreground-subtle">Prometheus</span>
                <code className="break-all">{running.origin}/metrics</code>
              </div>
            </div>
          </SettingsGroupCard>
          <Tabs value={wire} onValueChange={(value) => setWire(value as EngineApiWire)}>
            <TabsList
              aria-label="Engine API protocol"
              className="w-full max-w-full flex-wrap items-center justify-start gap-1 rounded-none bg-transparent p-0 group-data-horizontal/tabs:h-auto [&_[role=tab]]:h-7 [&_[role=tab]]:flex-none [&_[role=tab]]:rounded-lg [&_[role=tab]]:border [&_[role=tab]]:border-transparent [&_[role=tab]]:bg-transparent [&_[role=tab]]:px-2.5 [&_[role=tab]]:text-ui-base [&_[role=tab]]:font-normal [&_[role=tab]]:after:hidden [&_[role=tab]]:hover:bg-surface-hover [&_[role=tab]]:hover:text-foreground [&_[role=tab][data-state=active]]:border-input-border [&_[role=tab][data-state=active]]:bg-card-selected [&_[role=tab][data-state=active]]:font-semibold [&_[role=tab][data-state=active]]:text-foreground dark:[&_[role=tab][data-state=active]]:border-input-border dark:[&_[role=tab][data-state=active]]:bg-card-selected"
            >
              {running.protocols.map((item) => <TabsTrigger key={item} value={item}>{wireNames[item]}</TabsTrigger>)}
            </TabsList>
          </Tabs>
          {wire === "ollama" ? <p className="text-ui-sm text-foreground-subtle">
            Ollama chat requests use an already loaded model. Load a model in Local models first;
            only currently loaded chat IDs are offered here.
          </p> : null}
          <SettingsGroupCard>
            <div className="space-y-2.5 py-3">
              <div className="grid items-end gap-3 sm:grid-cols-[8.5rem_minmax(0,1fr)_8.5rem]">
                <label className="space-y-1 text-ui-base font-medium text-foreground">
                  <span>Operation</span>
                  <Select value={operation} onValueChange={(value) => setOperation(value as EngineApiOperation)}>
                    <SelectTrigger aria-label="API operation" className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>{operations.map((item) => <SelectItem key={item} value={item}>{operationNames[item]}</SelectItem>)}</SelectContent>
                  </Select>
                </label>
                {models.length ? (
                  <label className="min-w-0 space-y-1 text-ui-base font-medium text-foreground">
                    <span>Model ID</span>
                    <Select value={model} onValueChange={setModel}>
                      <SelectTrigger aria-label="API model" title={model} className="w-full font-mono text-ui-xs"><SelectValue /></SelectTrigger>
                      <SelectContent>{models.map((item) => <SelectItem key={item.id} value={item.id}>{item.id}{item.alias_of ? " (alias)" : ""}</SelectItem>)}</SelectContent>
                    </Select>
                  </label>
                ) : <div />}
                <label className="space-y-1 text-ui-base font-medium text-foreground">
                  <span>Example</span>
                  <Select value={language} onValueChange={(value) => setLanguage(value as EngineApiLanguage)}>
                    <SelectTrigger aria-label="API example language" className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent><SelectItem value="curl">cURL</SelectItem><SelectItem value="fetch">JavaScript fetch</SelectItem></SelectContent>
                  </Select>
                </label>
              </div>
              {snippetError ? <p role="alert" className="text-ui-sm text-destructive">{snippetError}</p> : (
                <div className="overflow-hidden rounded-lg border border-card-border bg-card">
                  <div className="flex items-center justify-between gap-2 border-b border-border bg-surface px-3 py-1.5">
                    <span className="font-mono text-ui-xs text-foreground-subtle">
                      {language === "curl" ? "cURL" : "JavaScript fetch"}
                    </span>
                    <Button type="button" variant="outline" size="xs" disabled={api.busy || !snippet} onClick={() => void api.copySnippet((fresh) => engineApiSnippet(fresh, wire, operation, model, language))}>
                      <Copy className="size-3.5" aria-hidden="true" /> Copy example
                    </Button>
                  </div>
                  <pre aria-label="API request example" className="max-h-72 overflow-x-auto overflow-y-auto p-2.5 font-mono text-ui-xs leading-snug whitespace-pre"><code>{snippet}</code></pre>
                </div>
              )}
              <p className="text-ui-xs text-foreground-subtle">
                {operation === "health" ? "Health confirms that the listener is responding; it does not prove model readiness."
                  : operation === "models" ? "The catalog shows IDs and capabilities currently served by this Engine."
                    : wire === "ollama" && operation === "chat" ? "The selected model must remain loaded while the Ollama request runs."
                      : "Running a copied request can load the selected model. This page does not send the example prompt or input."}
              </p>
              {!running.models.some((item) => item.capabilities.includes("embeddings")) ? <p className="text-ui-xs text-foreground-subtle">To enable embedding examples, choose an encoder with Use for embeddings in Model library.</p> : null}
            </div>
          </SettingsGroupCard>
          <EngineApiRequestBuilderCard
            key={running.epoch}
            models={engineApiModels(running, "chat", "openai").map((item) => item.id)}
            preferredModel={model}
            onRun={(request) => providerSettingsService.runOrvletEngineApiExample(running.epoch, request)}
          />
        </>
      ) : null}
      <EngineFfiSnippets copy={async (snippet) => {
        if (!platform.writeClipboardText) throw new Error("Clipboard unavailable.");
        await platform.writeClipboardText(snippet);
      }} />
      <CodingToolIntegrationsCard
        origin={running?.origin}
        model={codingToolModel}
        isRunning={Boolean(running)}
      />
    </section>
  );
}
