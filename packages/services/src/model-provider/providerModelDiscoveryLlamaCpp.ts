/**
 * llama.cpp facts for model discovery: the launch arguments a router lists for each model, and
 * the `/props` enrichment of a single-model `llama-server`. Split from providerModelDiscovery.ts;
 * reading either never loads a model.
 */
import type { DiscoveredModel, ProviderModelDiscoveryResult } from "./providerModelDiscoveryTypes.js";
import {
  compact,
  firstPositive,
  isRecord,
  joinPath,
  readBoolean,
  readNumber,
  readString,
  readStringArray,
  sortModels,
  type Http,
} from "./providerModelDiscoveryHttp.js";

/**
 * Launch facts of a model listed by a llama.cpp router (`llama serve` with several models): its
 * `status.args` (or the `status.preset` text) carry the instance's `--ctx-size`, and
 * `status.value` says whether it is loaded. Reading them never loads a model. A context size of 0
 * means "the model's trained window" and is not a report.
 */
export function llamaCppRouterLaunch(
  entry: Record<string, unknown>,
): { contextSize?: number; loaded?: boolean } | undefined {
  const status = isRecord(entry.status) ? entry.status : undefined;
  if (!status) return undefined;
  const args = readStringArray(status, "args");
  let contextSize: number | undefined;
  if (args) {
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!;
      const inline = /^--ctx-size=(\d+)$/.exec(arg);
      const value = inline ? inline[1] : arg === "--ctx-size" || arg === "-c" ? args[index + 1] : undefined;
      if (value !== undefined && /^\d+$/.test(value)) contextSize = Number(value);
    }
  }
  const preset = readString(status, "preset");
  if (contextSize === undefined && preset) {
    const match = /^\s*ctx-size\s*=\s*(\d+)\s*$/m.exec(preset);
    if (match) contextSize = Number(match[1]);
  }
  const value = readString(status, "value");
  const loaded = value === "loaded" ? true : value === "unloaded" ? false : undefined;
  if (contextSize === undefined && loaded === undefined) return undefined;
  return {
    ...(contextSize !== undefined && contextSize > 0 ? { contextSize } : {}),
    ...(loaded !== undefined ? { loaded } : {}),
  };
}

export async function enrichFromLlamaCppProps(
  http: Http,
  origin: URL,
  models: DiscoveredModel[],
): Promise<ProviderModelDiscoveryResult | undefined> {
  const props = await http.tryGetJson(joinPath(origin, "props"));
  if (!isRecord(props) || !isRecord(props.default_generation_settings)) return undefined;
  if (readString(props, "role") === "router") {
    // A router's own /props describes no model (its n_ctx is 0 and it has no chat template); each
    // model's facts come from its listing entry. Asking /props for a model would load it.
    return { runtime: "llama.cpp", models: sortModels(models), notes: [] };
  }
  const nCtx = readNumber(props.default_generation_settings, "n_ctx");
  const modalities = isRecord(props.modalities) ? props.modalities : undefined;
  const vision = modalities ? readBoolean(modalities, "vision") : undefined;
  const templateCaps = isRecord(props.chat_template_caps) ? props.chat_template_caps : undefined;
  const tools = templateCaps ? readBoolean(templateCaps, "supports_tools") : undefined;
  const template = readString(props, "chat_template");
  // The same signal Pi uses: a template that reads `enable_thinking` can switch reasoning on and off.
  const reasoning = template ? /enable_thinking|<think>/.test(template) || undefined : undefined;
  const enriched = models.map((model) =>
    compact<DiscoveredModel>({
      ...model,
      contextWindow: firstPositive(nCtx, model.contextWindow),
      maxContextWindow:
        model.maxContextWindow ??
        (nCtx !== undefined && model.contextWindow !== undefined && model.contextWindow !== nCtx
          ? model.contextWindow
          : undefined),
      supportsImage: vision ?? model.supportsImage,
      supportsToolCall: tools ?? model.supportsToolCall,
      supportsReasoning: reasoning ?? model.supportsReasoning,
      loaded: true,
    }),
  );
  const notes = [];
  if (props.chat_template === undefined || readBoolean(props, "jinja") === false) {
    notes.push("Tool calling with llama-server requires starting it with --jinja.");
  }
  return { runtime: "llama.cpp", models: sortModels(enriched), notes };
}
