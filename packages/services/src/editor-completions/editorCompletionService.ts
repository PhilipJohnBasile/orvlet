// The Local Host's editor completion service (specs/inline-tab-completion.md, "Host operation"):
// validates the request, resolves the editor's selected model, and sends one request through the FIM
// path (a keyless local OpenAI-compatible `/completions` endpoint, or this Host's Orvlet Engine) or
// the chat path (the agent runtime's workspace text generation). No retries; code and the engine
// token are never logged.
import { isLoopbackProviderBaseUrl } from "@orvlet/provider";
import { Emitter } from "@orvlet/rpc";
import { createFimRequest, supportsPreviews } from "./fimRequest.js";
import { z } from "zod";
import { isOrvletEngineBaseUrl, type OrvletEngineEndpoint } from "@orvlet/shared/orvlet-engine";
import {
  buildChatCompletionPrompt,
  buildEditFlowPrompt,
  buildEditSuggestionPrompt,
  EDIT_FLOW_MAX_OUTPUT_TOKENS,
  EDIT_FLOW_TIMEOUT_MS,
  editFlowRequestSchema,
  parseEditFlow,
  dropRevertingEditFlowSteps,
  type EditFlowResult,
  EDIT_SUGGESTION_MAX_OUTPUT_TOKENS,
  editSuggestionRequestSchema,
  parseEditSuggestion,
  type EditSuggestionResult,
  type EditorSpeculationObservation,
  EDITOR_COMPLETION_MAX_TOKENS,
  EDITOR_COMPLETION_TIMEOUT_MS,
  EDITOR_COMPLETION_TOKENS_PER_LINE,
  editorCompletionCancelSchema,
  editorCompletionDescribeRequestSchema,
  editorCompletionRequestSchema,
  shapeCompletion,
  type EditorCompletionDescription,
  type EditorCompletionFimFormat,
  type EditorCompletionResult,
  type EditorCompletionModelOverride,
  type FimModelFormat,
  type FimModelIdentity,
  EDIT_FLOW_REFUSED_PATH,
  editFlowPathsRequestSchema,
  isSecretFilePath,
} from "@orvlet/shared";
import type { IEditorCompletionService } from "./editorCompletions.js";
import { checkEditFlowPaths, editFlowFilesAllowed } from "./editFlowPaths.js";
import { requestEngineEditPrediction } from "./engineEditPrediction.js";
import type { FimComparisonService } from "./fimComparisonService.js";
import { completionFimFormat, type CompletionProviderFacts } from "./completionFimFormat.js";

export { completionFimFormat, type CompletionProviderFacts } from "./completionFimFormat.js";

/** Completions and edit suggestions never send a file that may contain secrets. */
export const SECRET_FILE_COMPLETIONS_OFF = "AI completions are off for files that may contain secrets.";

export interface CompletionModelSelection {
  providerId: string;
  modelId: string;
  options?: Record<string, unknown>;
}

export interface EditorCompletionServiceOptions {
  currentModel(): Promise<CompletionModelSelection | null>;
  describeProvider(providerId: string): CompletionProviderFacts | null;
  /** The reasoning levels the selected model offers (its registry option spec), when known. */
  reasoningLevels?(selection: CompletionModelSelection): readonly string[] | undefined;
  generateText(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    selection: CompletionModelSelection;
    prompt: string;
    querySource: string;
    maxOutputTokens: number;
    requestTimeoutMs: number;
    signal: AbortSignal;
  }): Promise<{ text: string }>;
  /**
   * This Host's Orvlet Engine: its loopback endpoint and per-process token, asked for each request
   * (starting the engine when needed). Absent on Hosts without an engine, which use the chat path.
   */
  engineEndpoint?: () => Promise<OrvletEngineEndpoint>;
  /**
   * Resolves a configured bearer token (such as `WISP_SERVE_TOKEN`) for an authenticated loopback
   * external FIM provider (`wisp-fim`, `wisp-gateway`, or loopback OpenAI-compatible server).
   */
  resolveBearerToken?: (providerId: string) => Promise<string | null>;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  timeoutMs?: number;
  logger?: { info(message: string, details?: Record<string, unknown>): void; warn(message: string, details?: Record<string, unknown>): void };
  /**
   * Whether the file may be sent (specs/inline-tab-completion.md, "Files that may contain secrets"):
   * the real-path check of the edit flow. Tests may replace it.
   */
  fileAllowed?: (request: { workspacePath: string; workspaceIdentity?: string; path: string }) => Promise<boolean>;
  /** Optional engine catalog lookup so library folder mounts (`library/<id>/...`) retain inferred repository/path identity. */
  describeEngineModel?: (modelId: string) => Promise<FimModelIdentity | null>;
  /** Row 1716: the preregistered model comparison (Local Host only). */
  fimComparison?: FimComparisonService;
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new Error(`Invalid completion request${issue?.path.length ? ` (${issue.path.join(".")})` : ""}: ${issue?.message ?? "unexpected value"}`);
}

export function createEditorCompletionService(options: EditorCompletionServiceOptions): IEditorCompletionService {
  const active = new Map<string, AbortController>();
  const previews = new Emitter<{ requestId: string; text: string }>();
  const now = options.now ?? Date.now;
  const fetcher = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? EDITOR_COMPLETION_TIMEOUT_MS;
  const fileAllowed =
    options.fileAllowed ??
    (async (request: { workspacePath: string; workspaceIdentity?: string; path: string }) =>
      (
        await checkEditFlowPaths({
          workspacePath: request.workspacePath,
          ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
          paths: [request.path],
        })
      ).accepted.length === 1);

  const resolve = async (modelOverride?: EditorCompletionModelOverride): Promise<{ selection: CompletionModelSelection; provider: CompletionProviderFacts } | { message: string }> => {
    const selection = modelOverride ?? await options.currentModel();
    if (!selection?.providerId || !selection.modelId) return { message: "Choose a model in Settings → Models to use AI completions." };
    const provider = options.describeProvider(selection.providerId);
    if (!provider) return { message: modelOverride
      ? "The selected completion model's provider is not configured."
      : "The current model's provider is not configured." };
    return { selection, provider };
  };

  /**
   * One chat-path request (edit suggestions, edit flow): consent for a remote provider, one
   * model call with a deadline and the request's abort signal, no retry. Engine edit predictions
   * use its authenticated loopback; other requests keep the runtime path. Code is never logged.
   */
  const chatRequest = async <T,>(input: {
    request: { requestId: string; workspacePath: string; workspaceIdentity?: string; remoteConsentProviderId?: string };
    consentMessage(providerName: string): string;
    prompt: string;
    querySource: string;
    maxOutputTokens: number;
    requestTimeoutMs: number;
    failurePrefix: string;
    prediction?: string;
    /** Ask for reasoning "disabled" when the model offers it (short structured answers). */
    disableReasoning?: boolean;
    predictionOwner?: { workspacePath: string; workspaceIdentity?: string; path: string };
    answer(text: string, context: { providerId: string; modelId: string; latencyMs: number; speculation?: EditorSpeculationObservation }): T;
  }): Promise<T | { status: "cancelled" } | { status: "unavailable" | "needs-consent" | "failed"; message: string; providerId?: string }> => {
    const { request } = input;
    const resolved = await resolve();
    if ("message" in resolved) return { status: "unavailable", message: resolved.message };
    const { provider } = resolved;
    // A reasoning model can spend the whole small output budget thinking and return no answer
    // (observed with a local Qwen3.5 on llama-server); turn reasoning off when the model offers it.
    const selection =
      input.disableReasoning && options.reasoningLevels?.(resolved.selection)?.includes("disabled")
        ? { ...resolved.selection, options: { ...resolved.selection.options, reasoningLevel: "disabled" } }
        : resolved.selection;
    if (!provider.local && request.remoteConsentProviderId !== provider.providerId) {
      return { status: "needs-consent", providerId: provider.providerId, message: input.consentMessage(provider.name) };
    }
    active.get(request.requestId)?.abort();
    const controller = new AbortController();
    active.set(request.requestId, controller);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, input.requestTimeoutMs);
    const started = now();
    try {
      const answer: { text: string; speculation?: EditorSpeculationObservation } =
        input.prediction && input.predictionOwner && provider.engine && provider.local && !provider.privacyFilter && options.engineEndpoint
        ? await requestEngineEditPrediction({
          modelId: selection.modelId, prompt: input.prompt, prediction: input.prediction,
          owner: input.predictionOwner,
          maxTokens: input.maxOutputTokens, target: await fimTarget(provider), fetcher, signal: controller.signal,
        })
        : await options.generateText({
        workspacePath: request.workspacePath,
        ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
        selection,
        prompt: input.prompt,
        querySource: input.querySource,
        maxOutputTokens: input.maxOutputTokens,
        requestTimeoutMs: input.requestTimeoutMs,
        signal: controller.signal,
      });
      controller.signal.throwIfAborted();
      const latencyMs = Math.max(0, now() - started);
      const result = input.answer(answer.text, { providerId: provider.providerId, modelId: selection.modelId, latencyMs,
        ...(answer.speculation ? { speculation: answer.speculation } : {}) });
      options.logger?.info("Editor model request", { requestId: request.requestId, querySource: input.querySource, latencyMs, status: (result as { status?: string }).status });
      return result;
    } catch (error) {
      if (controller.signal.aborted && !timedOut) return { status: "cancelled" };
      const message = timedOut
        ? `The model did not answer within ${Math.round(input.requestTimeoutMs / 1000)} s.`
        : `${input.failurePrefix}: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 300)}`;
      options.logger?.warn("Editor model request failed", { requestId: request.requestId, querySource: input.querySource, timedOut });
      return { status: "failed", message };
    } finally {
      clearTimeout(timer);
      if (active.get(request.requestId) === controller) active.delete(request.requestId);
    }
  };

  const comparison = (): FimComparisonService => {
    if (!options.fimComparison) throw new Error("Completion model comparisons are not available on this Host.");
    return options.fimComparison;
  };
  const engineAvailable = Boolean(options.engineEndpoint);
  const bearerAuthAvailable = Boolean(options.resolveBearerToken);
  const resolveModelMeta = async (provider: CompletionProviderFacts, modelId: string): Promise<FimModelIdentity | null> => {
    if (!provider.engine || !modelId.startsWith("library/") || !options.describeEngineModel) return null;
    return options.describeEngineModel(modelId).catch(() => null);
  };
  const fimFormat = (
    request: { fimFormat: EditorCompletionFimFormat },
    modelId: string,
    provider: CompletionProviderFacts,
    modelMeta?: FimModelIdentity | null,
  ) => completionFimFormat(request.fimFormat, modelId, provider, engineAvailable, bearerAuthAvailable, modelMeta);

  /** Where the FIM request goes: the provider's base URL (keyless or loopback bearer), or the running engine with its token. */
  const fimTarget = async (provider: CompletionProviderFacts): Promise<{ baseUrl: string; headers: Record<string, string> }> => {
    if (provider.engine) {
      const endpoint = await options.engineEndpoint!();
      // The Host only ever hands out this Mac's loopback; anything else is refused before sending code.
      if (!isOrvletEngineBaseUrl(endpoint.baseUrl)) throw new Error("The Orvlet Engine endpoint is not a loopback address.");
      return { baseUrl: endpoint.baseUrl, headers: { authorization: `Bearer ${endpoint.token}` } };
    }
    if (provider.keyless) return { baseUrl: provider.baseUrl!, headers: {} };
    if (!provider.baseUrl || !isLoopbackProviderBaseUrl(provider.baseUrl)) {
      throw new Error("Authenticated FIM is only allowed for loopback endpoints.");
    }
    const token = await options.resolveBearerToken?.(provider.providerId);
    if (!token?.trim()) {
      throw new Error("The saved API key is missing on this Mac. Enter it again in the provider settings.");
    }
    return { baseUrl: provider.baseUrl, headers: { authorization: `Bearer ${token.trim()}` } };
  };

  const fim = createFimRequest(fetcher, fimTarget, (requestId, text) => previews.fire({ requestId, text }));

  return {
    onDynamicCompletionPreview(id) {
      const { requestId } = parse(editorCompletionCancelSchema, { requestId: id });
      return (listener) => previews.event((event) => {
        if (event.requestId === requestId) listener(event.text);
      });
    },
    async describe(raw) {
      const request = parse(editorCompletionDescribeRequestSchema, raw);
      const resolved = await resolve(request.modelOverride);
      if ("message" in resolved) return { available: false, local: false, reason: resolved.message } satisfies EditorCompletionDescription;
      const modelMeta = await resolveModelMeta(resolved.provider, resolved.selection.modelId);
      const format = fimFormat(request, resolved.selection.modelId, resolved.provider, modelMeta);
      return {
        available: true,
        providerId: resolved.provider.providerId,
        providerName: resolved.provider.name,
        modelId: resolved.selection.modelId,
        local: resolved.provider.local,
        ...(supportsPreviews(resolved.provider, format, resolved.selection.modelId, modelMeta) ? { previews: true } : {}),
        path: format ? "fim" : "chat",
        ...(format ? { fimFormat: format } : {}),
      };
    },

    async complete(raw): Promise<EditorCompletionResult> {
      const request = parse(editorCompletionRequestSchema, raw);
      active.get(request.requestId)?.abort();
      const controller = new AbortController();
      active.set(request.requestId, controller);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      const started = now();
      let format: FimModelFormat | null = null;
      try {
        if (isSecretFilePath(request.fileName) || !(await fileAllowed(request))) return { status: "unavailable", message: SECRET_FILE_COMPLETIONS_OFF };
        const resolved = await resolve(request.modelOverride);
        if ("message" in resolved) return { status: "unavailable", message: resolved.message };
        const { selection, provider } = resolved;
        if (!provider.local && request.remoteConsentProviderId !== provider.providerId) {
          return { status: "needs-consent", providerId: provider.providerId, message: `Code near the cursor would be sent to ${provider.name}.` };
        }
        const modelMeta = await resolveModelMeta(provider, selection.modelId);
        controller.signal.throwIfAborted();
        format = fimFormat(request, selection.modelId, provider, modelMeta);
        const answer = format
          ? await fim(request, selection, provider, format, controller.signal, modelMeta)
          : (
              await options.generateText({
                workspacePath: request.workspacePath,
                ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
                selection,
                prompt: buildChatCompletionPrompt(request),
                querySource: "editor_completion",
                maxOutputTokens: Math.min(EDITOR_COMPLETION_MAX_TOKENS, EDITOR_COMPLETION_TOKENS_PER_LINE * request.maxLines),
                requestTimeoutMs: timeoutMs,
                signal: controller.signal,
              })
            ).text;
        controller.signal.throwIfAborted();
        const latencyMs = Math.max(0, now() - started);
        const text = shapeCompletion(answer, request);
        options.logger?.info("Editor completion", { requestId: request.requestId, path: format ? "fim" : "chat", latencyMs, characters: text.length });
        return text
          ? { status: "ok", text, providerId: provider.providerId, modelId: selection.modelId, path: format ? "fim" : "chat", latencyMs }
          : { status: "empty", latencyMs };
      } catch (error) {
        if (controller.signal.aborted && !timedOut) return { status: "cancelled" };
        const message = timedOut
          ? `The model did not answer within ${Math.round(timeoutMs / 1000)} s.`
          : `The completion request failed: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 300)}`;
        options.logger?.warn("Editor completion failed", { requestId: request.requestId, path: format ? "fim" : "chat", timedOut });
        return { status: "failed", message };
      } finally {
        clearTimeout(timer);
        if (active.get(request.requestId) === controller) active.delete(request.requestId);
      }
    },

    async suggestEdit(raw): Promise<EditSuggestionResult> {
      const request = parse(editSuggestionRequestSchema, raw);
      if (isSecretFilePath(request.fileName) || !(await fileAllowed(request))) return { status: "unavailable", message: SECRET_FILE_COMPLETIONS_OFF };
      return chatRequest({
        request,
        consentMessage: (name) => `Code near the cursor would be sent to ${name}.`,
        prompt: buildEditSuggestionPrompt(request),
        prediction: request.region,
        predictionOwner: request,
        querySource: "editor_edit_suggestion",
        maxOutputTokens: EDIT_SUGGESTION_MAX_OUTPUT_TOKENS,
        requestTimeoutMs: timeoutMs,
        failurePrefix: "The edit suggestion request failed",
        answer: (text, context): EditSuggestionResult => {
          const region = parseEditSuggestion(text, request.region, request.recentEdits);
          return region !== null ? { status: "ok", region, ...context } : { status: "empty", latencyMs: context.latencyMs };
        },
      });
    },

    async synthesizeEditFlow(raw): Promise<EditFlowResult> {
      const request = parse(editFlowRequestSchema, raw);
      // Every tracked file must still be a regular, non-secret file inside the project's real root.
      if (!(await editFlowFilesAllowed(request))) return { status: "failed", message: EDIT_FLOW_REFUSED_PATH };
      return chatRequest({
        request,
        consentMessage: (name) => `Your edits would be sent to ${name}.`,
        prompt: buildEditFlowPrompt(request),
        querySource: "editor_edit_flow",
        maxOutputTokens: EDIT_FLOW_MAX_OUTPUT_TOKENS,
        disableReasoning: true,
        requestTimeoutMs: options.timeoutMs ?? EDIT_FLOW_TIMEOUT_MS,
        failurePrefix: "The request failed",
        answer: (text, context): EditFlowResult => {
          const flow = parseEditFlow(text);
          // A step that only undoes the developer's own edits is not a next step (revert guard).
          const steps = flow ? dropRevertingEditFlowSteps(flow.steps, request.files) : [];
          return flow && steps.length > 0 ? { status: "ok", intent: flow.intent, steps, ...context } : { status: "empty", latencyMs: context.latencyMs };
        },
      });
    },

    async checkEditFlowPaths(raw) {
      return checkEditFlowPaths(parse(editFlowPathsRequestSchema, raw));
    },

    async cancel(raw) {
      const request = parse(editorCompletionCancelSchema, raw);
      active.get(request.requestId)?.abort();
    },

    async listFimComparisonModels() {
      return (await comparison().listModels());
    },
    async getFimComparison(request) {
      return await comparison().get(localWorkspace(request));
    },
    async registerFimComparison(request) {
      return await comparison().register({ ...request, ...localWorkspace(request) });
    },
    async runFimComparison(request) {
      return await comparison().run({ ...localWorkspace(request), contractHash: request.contractHash });
    },
    async cancelFimComparison(request) {
      await comparison().cancel(localWorkspace(request));
    },
  };
}

/** The comparison reads a project's files and sends them to local models only: never a remote workspace. */
function localWorkspace(request: { workspacePath?: unknown; workspaceIdentity?: unknown }): { workspacePath: string; workspaceIdentity?: string } {
  if (typeof request?.workspacePath !== "string" || !request.workspacePath.trim()) throw new Error("A project folder is required.");
  const identity = typeof request.workspaceIdentity === "string" ? request.workspaceIdentity.trim() : "";
  if (identity.startsWith("remote:")) throw new Error("Completion model comparisons run on local projects only.");
  return { workspacePath: request.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) };
}
