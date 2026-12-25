// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2927 (specs/task-knob-tuning.md, "Presets and automatic application"): the saved task presets of an
// Orvlet Engine model travel to the agent with the engine endpoint of each model request, so the request's
// task kind picks its knobs. Other providers' replies and BERT task checkpoints are passed through.
import type { OrvletProviderRuntimeHeadersRequestParams, OrvletProviderRuntimeHeadersResponse } from "@orvlet/shared";
import { isOrvletEngineBaseUrl } from "@orvlet/shared/orvlet-engine";
import { orvletBertTaskModelSchema } from "@orvlet/shared/orvlet-engine-bert-tasks";
import type { RequestTaskPresets } from "@orvlet/shared/task-tuning";

type Resolver = (request: OrvletProviderRuntimeHeadersRequestParams) => Promise<OrvletProviderRuntimeHeadersResponse>;

export function withEngineTaskPresets(resolve: Resolver, presets: (modelId: string) => Promise<RequestTaskPresets>): Resolver {
  return async (request) => {
    const response = await resolve(request);
    if (!response.headersApplied || !isOrvletEngineBaseUrl(response.requestAuth?.baseUrl)) return response;
    const modelId = request.modelSelection.modelId;
    if (orvletBertTaskModelSchema.safeParse(modelId).success) return response;
    const found = await presets(modelId).catch(() => ({}));
    if (Object.keys(found).length === 0) return response;
    return { ...response, requestAuth: { ...response.requestAuth, taskPresets: found } };
  };
}
