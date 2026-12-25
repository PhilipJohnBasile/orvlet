import type { OrvletEngineApiRunning } from "@orvlet/shared/orvlet-engine-api";

export type EngineApiWire = "openai" | "anthropic" | "ollama";
export type EngineApiOperation = "chat" | "responses" | "models" | "embeddings" | "health";
export type EngineApiLanguage = "curl" | "fetch";
const quoteShell = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function engineApiModels(view: OrvletEngineApiRunning, operation: EngineApiOperation, wire?: EngineApiWire) {
  const capability = operation === "chat" || operation === "responses" ? "chat" : operation === "embeddings" ? "embeddings" : undefined;
  return capability ? view.models.filter((model) => model.capabilities.includes(capability) && (operation !== "chat" || wire !== "ollama" || model.loaded === true)) : [];
}

export function engineApiOperations(view: OrvletEngineApiRunning, wire: EngineApiWire): EngineApiOperation[] {
  if (!view.protocols.includes(wire)) return [];
  const chat = wire !== "openai" || view.capabilities.includes("openai-chat");
  const responses = wire === "openai" && view.capabilities.includes("responses");
  return [
    ...(chat && engineApiModels(view, "chat", wire).length ? ["chat" as const] : []),
    ...(responses && engineApiModels(view, "responses", wire).length ? ["responses" as const] : []),
    "models",
    ...(wire !== "anthropic" && view.capabilities.includes("embeddings") && engineApiModels(view, "embeddings").length ? ["embeddings" as const] : []),
    ...(view.health ? ["health" as const] : []),
  ];
}

export function engineApiRequest(view: OrvletEngineApiRunning, wire: EngineApiWire, operation: EngineApiOperation, model?: string) {
  if (!engineApiOperations(view, wire).includes(operation)) throw new Error("This API operation is not available in the current Engine.");
  if ((operation === "chat" || operation === "responses" || operation === "embeddings") && !engineApiModels(view, operation, wire).some((item) => item.id === model))
    throw new Error("This model is no longer available for the selected API operation.");
  if (operation === "embeddings" && new TextEncoder().encode(model).byteLength > 256)
    throw new Error("This encoder ID exceeds the native embedding API's 256-byte limit.");
  const path = operation === "health" ? "/health"
    : operation === "models" ? wire === "ollama" ? "/api/tags" : "/v1/models"
    : operation === "embeddings" ? wire === "ollama" ? "/api/embed" : "/v1/embeddings"
    : operation === "responses" ? "/v1/responses"
    : wire === "anthropic" ? "/v1/messages" : wire === "ollama" ? "/api/chat" : "/v1/chat/completions";
  const messages = [{ role: "user", content: "Say hello in one short sentence." }];
  const body = operation === "embeddings" ? { model, input: "A short example document." }
    : operation === "responses" ? { model, input: "Say hello in one short sentence.", max_output_tokens: 128, stream: false }
    : operation === "chat" ? wire === "ollama" ? { model, messages, stream: false, think: false, options: { num_predict: 128 } }
      : { model, messages, max_tokens: 128, stream: false }
      : undefined;
  return { url: `${view.origin}${path}`, method: body ? "POST" : "GET", body };
}

export function engineApiSnippet(view: OrvletEngineApiRunning, wire: EngineApiWire, operation: EngineApiOperation, model: string | undefined, language: EngineApiLanguage): string {
  const request = engineApiRequest(view, wire, operation, model);
  const headers = [
    wire === "anthropic" ? 'x-api-key: ${ORVLET_API_KEY:?Set ORVLET_API_KEY first}' : 'Authorization: Bearer ${ORVLET_API_KEY:?Set ORVLET_API_KEY first}',
    ...(wire === "anthropic" ? ["anthropic-version: 2023-06-01"] : []),
    ...(request.body ? ["Content-Type: application/json"] : []),
  ];
  if (language === "curl") {
    const bodyLines = request.body
      ? (() => {
          const pretty = JSON.stringify(request.body, null, 2);
          return [`  --data-binary ${quoteShell(pretty)}`];
        })()
      : [];
    return [
      `curl --fail-with-body --silent --show-error ${quoteShell(request.url)}`,
      ...headers.map((header, index) => `  -H ${index === 0 ? `"${header}"` : quoteShell(header)}`),
      ...bodyLines,
    ].join(" \\\n");
  }
  return [
    "// Node.js 18+ (save as example.mjs, then run node example.mjs)",
    "const key = process.env.ORVLET_API_KEY;",
    'if (!key) throw new Error("Set ORVLET_API_KEY first.");',
    `const response = await fetch(${JSON.stringify(request.url)}, {`,
    `  method: ${JSON.stringify(request.method)},`,
    "  headers: {",
    wire === "anthropic" ? '    "x-api-key": key,' : '    "Authorization": `Bearer ${key}`,',
    ...(wire === "anthropic" ? ['    "anthropic-version": "2023-06-01",'] : []),
    ...(request.body ? ['    "Content-Type": "application/json",'] : []),
    "  },",
    ...(request.body ? [`  body: JSON.stringify(${JSON.stringify(request.body)}),`] : []),
    "});",
    'if (!response.ok) throw new Error(`Request failed: ${response.status}`);',
    "console.log(await response.json());",
  ].join("\n");
}
