import { getCurrentModelInvocationContext } from "@orvlet/contracts";
import { isOrvletEngineBaseUrl } from "@orvlet/shared/orvlet-engine";
import { recordOrvletEngineSessionRequest } from "./orvlet-engine-session-wipe.js";

type ProviderFetch = typeof globalThis.fetch;

const ELIGIBILITY_FIELD = "orvlet_prompt_cache_eligible";
const ONE_SHOT_FIELD = "orvlet_one_shot";
const SPECULATION_FIELD = "orvlet_speculation";
const DRAFT_TRAINING_EXCLUDED_FIELD = "orvlet_draft_training_excluded";

/** Runtime-gates automatic cache persistence and keeps the private Engine field off other APIs. */
export function createOrvletPromptCacheEligibilityFetch(input: {
  readonly fetch: ProviderFetch;
  readonly providerId: string;
  readonly baseURL: string;
}): ProviderFetch {
  const isEngineEndpoint =
    input.providerId === "orvlet-engine" && isOrvletEngineBaseUrl(input.baseURL);

  return async (request, init) => {
    const bodyText = await readJsonBodyText(request, init);
    if (bodyText === undefined) return input.fetch(request, init);

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      return input.fetch(request, init);
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return input.fetch(request, init);
    }

    const patched = { ...(body as Record<string, unknown>) };
    if (isEngineEndpoint) {
      const invocation = getCurrentModelInvocationContext();
      patched[ELIGIBILITY_FIELD] = invocation?.cachePersistenceAllowed === true;
      if (invocation?.oneShotSideRequest === true) patched[ONE_SHOT_FIELD] = true;
      else delete patched[ONE_SHOT_FIELD];
      // Row 2765: exclude phone-local, ephemeral/private, unpersisted, and privacy-filtered/redacted chats
      // from the local idle draft-head training corpus.
      const draftTrainingExcluded =
        invocation?.phoneLocalOnly === true ||
        invocation?.engineSessionWipeEligible === true ||
        invocation?.cachePersistenceAllowed !== true ||
        invocation?.privacyFilterActive === true;
      if (draftTrainingExcluded) patched[DRAFT_TRAINING_EXCLUDED_FIELD] = true;
      else delete patched[DRAFT_TRAINING_EXCLUDED_FIELD];
      // Row 2585: the agent's saved speculation setting goes with every request; the engine applies
      // `off` or `self` per request and keeps its load-time choice for `auto`.
      if (invocation?.engineSpeculationRequest) patched[SPECULATION_FIELD] = invocation.engineSpeculationRequest;
      else delete patched[SPECULATION_FIELD];
      // Row 2927: task-preset knobs fill only fields this request did not already set.
      const presetFields = invocation?.taskPresetRequestFields;
      if (presetFields) {
        for (const [key, value] of Object.entries(presetFields)) {
          if (!Object.prototype.hasOwnProperty.call(patched, key)) patched[key] = value;
        }
      }
      // Remember, in memory only, which endpoint and key this session used so that ending it can
      // wipe them (specs/orvlet-engine-cache-and-reasoning.md, "Session wipe").
      recordOrvletEngineSessionRequest({
        scope: invocation?.promptCacheScope,
        familyScope: invocation?.promptCacheFamilyScope,
        request,
        init,
        body: patched,
        temporary: invocation?.engineSessionWipeEligible === true,
      });
    } else {
      delete patched[ELIGIBILITY_FIELD];
      delete patched[ONE_SHOT_FIELD];
      delete patched[SPECULATION_FIELD];
      delete patched[DRAFT_TRAINING_EXCLUDED_FIELD];
      const original = body as Record<string, unknown>;
      if (
        !(ELIGIBILITY_FIELD in original) &&
        !(ONE_SHOT_FIELD in original) &&
        !(SPECULATION_FIELD in original) &&
        !(DRAFT_TRAINING_EXCLUDED_FIELD in original)
      ) {
        return input.fetch(request, init);
      }
    }

    const patchedBody = JSON.stringify(patched);
    if (request instanceof Request) {
      return input.fetch(new Request(request, { ...init, body: patchedBody }));
    }
    return input.fetch(request, { ...init, body: patchedBody });
  };
}

async function readJsonBodyText(
  request: RequestInfo | URL,
  init: RequestInit | undefined,
): Promise<string | undefined> {
  if (typeof init?.body === "string") return init.body;
  if (init?.body !== undefined && init.body !== null) return undefined;
  if (request instanceof Request && request.body !== null) return request.clone().text();
  return undefined;
}
