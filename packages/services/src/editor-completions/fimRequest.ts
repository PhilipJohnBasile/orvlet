import { isLoopbackProviderBaseUrl, wispRookProtocol } from "@orvlet/provider";
import { z } from "zod";
import { COMPLETION_PACKED_FILE_BYTES, EDITOR_COMPLETION_MAX_TOKENS, EDITOR_COMPLETION_TOKENS_PER_LINE,
  fimStopTokens, formatFimPrompt, isNonianScaleEngineModel, neutralizeFimText, shapeCompletion,
  type EditorCompletionRequest, type FimModelFormat, type FimModelIdentity } from "@orvlet/shared";
import type { CompletionProviderFacts } from "./completionFimFormat.js";
import { createWorkspaceEditRings, packEditorFimPrompt, shouldUseFimContextPacker } from "./fimContextPacking.js";
import { createFimIndexOwner, readFimRepoContext } from "./fimRepoContext.js";
import { readFimStream } from "./readFimStream.js";

const fimResponseSchema = z.object({ choices: z.array(z.object({ text: z.string() }).passthrough()).min(1) }).passthrough();
const productFillSchema = z.object({ text: z.string() });

export function supportsPreviews(
  provider: CompletionProviderFacts,
  format: FimModelFormat | null,
  modelId: string,
  modelMeta?: FimModelIdentity | null,
) {
  return provider.engine && format === "qwen" && (
    /(?:^|[/_-])wisp-2\.1-(?:1\.5b-pro|0\.5b-fast)(?:-mlx)?$/iu.test(modelId) ||
    isNonianScaleEngineModel({ id: modelId, repository: modelMeta?.repository, path: modelMeta?.path })
  );
}

export function createFimRequest(
  fetcher: typeof globalThis.fetch,
  fimTarget: (provider: CompletionProviderFacts) => Promise<{ baseUrl: string; headers: Record<string, string> }>,
  publish: (id: string, text: string) => void,
) {
  const indexOwner = createFimIndexOwner();
  const editRings = createWorkspaceEditRings();
  return async (
    request: EditorCompletionRequest,
    selection: { modelId: string },
    provider: CompletionProviderFacts,
    format: FimModelFormat,
    signal: AbortSignal,
    modelMeta?: FimModelIdentity | null,
  ) => {
    const rook = provider.engine ? undefined : wispRookProtocol(selection.modelId, provider.baseUrl, provider.templateId);
    const product = rook === "product";
    const engineFim = supportsPreviews(provider, format, selection.modelId, modelMeta);
    const structured = rook || engineFim;
    const localQwenContextEligible = !rook && format === "qwen" && provider.local && !provider.privacyFilter;
    const useContextPacker = localQwenContextEligible && !structured && shouldUseFimContextPacker(request);
    const context = localQwenContextEligible && (engineFim || request.contextPaths)
      ? await readFimRepoContext(request, useContextPacker ? { maxFileBytes: COMPLETION_PACKED_FILE_BYTES } : undefined)
      : undefined;
    signal.throwIfAborted();
    const target = await fimTarget(provider);
    signal.throwIfAborted();
    const stream = engineFim && request.previews === true;
    const route = structured ? "fim/completions" : "completions";
    const base = target.baseUrl.replace(/\/+$/u, "");
    const url = product ? `${base.replace(/\/v1$/u, "")}/fill` : `${base}/${route}`;
    const hasAuthorizationHeader = Object.keys(target.headers).some(
      (key) => key.toLowerCase() === "authorization",
    );
    if (hasAuthorizationHeader) {
      let configuredOrigin: string;
      let requestOrigin: string;
      try {
        configuredOrigin = new URL(target.baseUrl).origin;
        requestOrigin = new URL(url).origin;
      } catch {
        throw new Error("Authenticated FIM requests require a valid loopback base URL.");
      }
      if (!isLoopbackProviderBaseUrl(target.baseUrl) || requestOrigin !== configuredOrigin) {
        throw new Error("Authenticated FIM requests can only target the configured loopback origin.");
      }
    }
    const rawPrompt = useContextPacker
      ? packEditorFimPrompt({
          activeFile: request.fileName,
          prefix: request.prefix,
          suffix: request.suffix,
          ...(context ? { context } : {}),
          ...(request.recentEdits ? { recentEdits: request.recentEdits } : {}),
          editRing: editRings.forWorkspace(request),
          ...(request.contextTokenBudget !== undefined ? { tokenBudget: request.contextTokenBudget } : {}),
        })
      : formatFimPrompt(request.prefix, request.suffix, format, context);
    const response = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...target.headers },
      body: JSON.stringify(product ? { prefix: request.prefix, suffix: request.suffix } : {
        model: selection.modelId,
        ...(structured ? {
          prefix: neutralizeFimText(request.prefix),
          ...(context ? { workspace_index: {
            owner: indexOwner(request), target: context.target, files: Object.fromEntries(
              context.files.filter((file) => !file.text.includes("<|")).map((file) => [file.relativePath, file.text]),
            ),
          } } : {}),
          suffix: neutralizeFimText(request.suffix),
          ...(engineFim ? { fim_format: "spm", single_flight: false } : {}),
        } : { prompt: rawPrompt }),
        max_tokens: Math.min(EDITOR_COMPLETION_MAX_TOKENS, EDITOR_COMPLETION_TOKENS_PER_LINE * request.maxLines),
        ...(!rook ? { temperature: engineFim ? 0 : 0.2, stop: [...fimStopTokens(format), "\n\n\n"] } : {}),
        stream,
      }),
      signal,
      // A redirect could send the code to another host; the request fails instead.
      redirect: "error",
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 200);
      throw new Error(`The model server answered ${response.status}${detail ? `: ${detail}` : ""}`);
    }
    if (stream) return readFimStream(response, signal, (text) => {
      publish(request.requestId, shapeCompletion(text, request));
    });
    const json: unknown = await response.json();
    if (product) {
      const body = productFillSchema.safeParse(json);
      if (!body.success) throw new Error("The Nonian product adapter returned a fill without text.");
      return body.data.text;
    }
    const body = fimResponseSchema.safeParse(json);
    if (!body.success) throw new Error("The model server's answer has no completion text.");
    return body.data.choices[0]!.text;
  };
}
