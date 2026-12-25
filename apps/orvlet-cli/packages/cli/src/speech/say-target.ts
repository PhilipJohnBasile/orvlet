// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Route selection, auto-discovery binding, and deterministic sampling flag parsing for `orvlet speech`
// (row 2991, specs/local-speech-routes.md).

import { resolve } from "node:path";
import {
  isOpenSpeechRouteId,
  selectAutoOpenSpeechCheckpoint,
  type DiscoveredOpenSpeechCheckpoint,
} from "@orvlet/shared/open-speech-models";
import {
  detectSpeechFolderConfig,
  discoverOpenSpeechModels,
  resolveSpeechDiscoveryConfig,
} from "./discovery.js";
import { SpeechCommandError } from "./profiles.js";
import { SPEECH_ROUTES, type SpeechRoute } from "./routes.js";

export interface SpeechSamplingInput {
  temperature?: string | undefined;
  seed?: string | undefined;
  deterministic?: boolean | undefined;
}

export function parseSamplingFlags(values: SpeechSamplingInput): {
  temperature?: number;
  seed?: number;
  deterministic: boolean;
} {
  let temperature: number | undefined;
  if (values.temperature !== undefined) {
    const parsed = Number(values.temperature);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2) {
      throw new SpeechCommandError("--temperature must be a number between 0 and 2.", 2);
    }
    temperature = parsed;
  }
  let seed: number | undefined;
  if (values.seed !== undefined) {
    const parsed = Number(values.seed);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 2_147_483_647) {
      throw new SpeechCommandError("--seed must be a whole number between 0 and 2147483647.", 2);
    }
    seed = parsed;
  }
  if (values.deterministic) {
    temperature ??= 0;
    seed ??= 0;
  }
  const deterministic = Boolean(values.deterministic || seed !== undefined || temperature === 0);
  return {
    ...(temperature !== undefined ? { temperature } : {}),
    ...(seed !== undefined ? { seed } : {}),
    deterministic,
  };
}

export async function resolveSayTarget(
  values: {
    route?: string | undefined;
    "model-dir"?: string | undefined;
    "models-dir"?: string | undefined;
    profile?: string | undefined;
    "designed-voice"?: string | undefined;
  },
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ route: SpeechRoute; modelDir: string | undefined; discovered?: DiscoveredOpenSpeechCheckpoint }> {
  const rawRoute = values.route?.trim();
  const explicitModelDir = values["model-dir"] ? resolve(cwd, values["model-dir"]) : undefined;
  const hasReferenceVoice = values.profile !== undefined || values["designed-voice"] !== undefined;

  if (!rawRoute || rawRoute === "auto") {
    if (!rawRoute && !explicitModelDir) {
      throw new SpeechCommandError("--route is required (or pass --route auto to select a discovered local checkpoint).", 2);
    }
    if (explicitModelDir) {
      const detected = await detectSpeechFolderConfig(explicitModelDir);
      if (detected.ok) {
        const matched = SPEECH_ROUTES.find((candidate) => candidate.id === detected.routeId);
        if (matched) return { route: matched, modelDir: explicitModelDir };
      }
      throw new SpeechCommandError(
        `model-architecture-unsupported: could not auto-detect a supported local speech architecture in ${explicitModelDir}.`,
        1,
        "model-architecture-unsupported",
      );
    }
    const cfg = await resolveSpeechDiscoveryConfig({ modelsDir: values["models-dir"], cwd, env });
    const discoveredList = await discoverOpenSpeechModels({ modelsDirs: cfg.modelsDirs, explicitPaths: cfg.explicitPaths, env });
    const chosen = selectAutoOpenSpeechCheckpoint(discoveredList, { hasReferenceVoice });
    if (!chosen || !chosen.modelDir) {
      throw new SpeechCommandError(
        `model-missing: no compatible local speech checkpoint was found in configured model folders (${cfg.modelsDirs.join(", ") || "none configured"}); nothing is downloaded and macOS system voices are never substituted.`,
        1,
        "model-missing",
      );
    }
    const route = SPEECH_ROUTES.find((candidate) => candidate.id === chosen.routeId)!;
    return { route, modelDir: chosen.modelDir, discovered: chosen };
  }

  const route = SPEECH_ROUTES.find((candidate) => candidate.id === rawRoute);
  if (!route || route.task === "transcribe" || route.task === "design") {
    throw new SpeechCommandError(`say needs a speak or clone route (see "speech routes"), got "${rawRoute}".`, 2);
  }
  if (!explicitModelDir && isOpenSpeechRouteId(route.id)) {
    const cfg = await resolveSpeechDiscoveryConfig({ modelsDir: values["models-dir"], cwd, env });
    const discoveredList = await discoverOpenSpeechModels({ modelsDirs: cfg.modelsDirs, explicitPaths: cfg.explicitPaths, env });
    const match = discoveredList.find((entry) => entry.routeId === route.id && entry.installed && entry.modelDir);
    if (match?.modelDir) return { route, modelDir: match.modelDir, discovered: match };
  }
  return { route, modelDir: explicitModelDir };
}

export async function buildDiscoveredRoutes(
  values: { discover?: boolean | undefined; "models-dir"?: string | undefined },
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<SpeechRoute[]> {
  const cfg = await resolveSpeechDiscoveryConfig({ modelsDir: values["models-dir"], cwd, env });
  const shouldDiscover = Boolean(
    values.discover || values["models-dir"] || cfg.modelsDirs.length > 0 || Object.keys(cfg.explicitPaths).length > 0,
  );
  const discoveredById = new Map<string, DiscoveredOpenSpeechCheckpoint>();
  if (shouldDiscover) {
    const discovered = await discoverOpenSpeechModels({ modelsDirs: cfg.modelsDirs, explicitPaths: cfg.explicitPaths, env });
    for (const item of discovered) discoveredById.set(item.routeId, item);
  }
  return SPEECH_ROUTES.map((route) => {
    const disc = discoveredById.get(route.id);
    return disc ? { ...route, licence: disc.license.name, discovered: disc } : route;
  });
}
