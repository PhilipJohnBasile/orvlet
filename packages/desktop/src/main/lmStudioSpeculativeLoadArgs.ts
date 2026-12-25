import { isLoopbackHost } from "@orvlet/shared";
import {
  lmStudioCliLoadRequestSchema,
  type LmStudioCliLoadRequest as SharedLmStudioCliLoadRequest,
  type LmStudioSpeculativeLoadOptions,
} from "@orvlet/shared/lmStudioSpeculativeLoad";

export type { LmStudioSpeculativeLoadOptions };

export interface LmStudioCliLoadRequest extends SharedLmStudioCliLoadRequest {}

/**
 * Builds one argv vector for every LM Studio CLI load option. The subcommand is included here so
 * ordinary and speculative loads cannot drift into separate process invocation paths.
 */
export function buildLmStudioCliLoadArgs(untrustedRequest: LmStudioCliLoadRequest, exactModelPath?: string): string[] {
  const request = lmStudioCliLoadRequestSchema.parse(untrustedRequest);
  const model = safeModelReference(request.model, "Main model");
  lmStudioCliHost(request.baseUrl);
  // `lms load <key>` matches keys fuzzily and opens an interactive picker when another downloaded
  // key also matches (qwen/qwen3-4b and qwen/qwen3-14b). Main never answers CLI prompts, so a
  // resolved load names the model's exact path from `lms ls --json` instead.
  const args =
    exactModelPath === undefined ? ["load", model] : ["load", "--exact", safeModelReference(exactModelPath, "Main model path")];
  const loadOptions = request.loadOptions;
  if (loadOptions?.contextLength !== undefined) args.push("--context-length", String(loadOptions.contextLength));
  if (loadOptions?.gpu !== undefined) args.push("--gpu", String(loadOptions.gpu));
  if (loadOptions?.parallel !== undefined) args.push("--parallel", String(loadOptions.parallel));
  if (loadOptions?.ttlSeconds !== undefined) args.push("--ttl", String(loadOptions.ttlSeconds));

  const speculative = request.speculative;
  if (speculative) {
    const { mode, maxTokens, minTokens, minContinueProbability } = speculative;
    if (mode === "simple") {
      const { draftModel } = speculative;
      if (!draftModel) throw new Error("Draft Simple requires a draft model.");
      args.push("--speculative-draft-simple", "--speculative-draft-model", safeModelReference(draftModel, "Draft model"));
    } else {
      args.push("--speculative-draft-mtp");
    }
    if (maxTokens !== undefined) args.push("--speculative-draft-max-tokens", String(maxTokens));
    if (minTokens !== undefined) args.push("--speculative-draft-min-tokens", String(minTokens));
    if (minContinueProbability !== undefined) {
      args.push("--speculative-draft-min-continue-probability", String(minContinueProbability));
    }
  }
  return args;
}

/** Existing row-661 helper name retained as a thin alias to the shared argument builder. */
export function buildLmStudioSpeculativeLoadArgs(request: LmStudioCliLoadRequest): string[] {
  return buildLmStudioCliLoadArgs(request);
}

function safeModelReference(value: string, label: string): string {
  const trimmed = value.trim();
  const hasControlCharacter = Array.from(trimmed).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 0x20 || codePoint === 0x7f;
  });
  if (!trimmed || trimmed !== value || trimmed.length > 1024 || /^[\s-]/u.test(trimmed) || hasControlCharacter) {
    throw new Error(`${label} must be a non-empty LM Studio model key without control characters.`);
  }
  return trimmed;
}

/** The installed CLI targets LM Studio's default local server and has no --host option. */
export function lmStudioCliHost(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("LM Studio needs a valid HTTP base URL.");
  }
  if (
    url.protocol !== "http:" ||
    !isLoopbackHost(url.hostname) ||
    url.port !== "1234" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["", "/", "/v1", "/v1/"].includes(url.pathname)
  ) {
    throw new Error("LM Studio CLI loads require the default local HTTP server at port 1234 without credentials or a custom path.");
  }
  return url.origin;
}
