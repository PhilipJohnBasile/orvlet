// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Writes the Orvlet-owned folders and files a Pi or OpenCode launch uses instead of the user's own
// `~/.pi` and `~/.config/opencode` (rows 2276, 2278, 2280; specs/harness-runtime.md).
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  FLINT_TOOL_GUIDANCE_NOTE,
  buildAgentLauncherCommand,
  type AgentLauncherTarget,
  harnessDirectories,
  piIsolatedModelsJson,
  type HarnessDirectories,
  type NormalizedAgentLauncherEndpoint,
} from "@orvlet/shared/agent-launchers";

/** Request limit sent as `max_tokens` to a local Flint server. */
export const FLINT_HARNESS_MAX_TOKENS = 8192;
export const PI_KEY_ENV = "ORVLET_PI_API_KEY";

export interface PreparedHarnessRuntime {
  dirs: HarnessDirectories;
  maxTokens: number;
  guidancePath?: string;
  /** Extra environment (a Pi key is passed through the environment, never written to disk). */
  env: Record<string, string>;
}

export async function prepareHarnessRuntime(input: {
  base: string;
  targetId: "pi" | "opencode";
  endpoint: NormalizedAgentLauncherEndpoint;
  model: string;
  apiKey?: string;
  maxTokens?: number;
}): Promise<PreparedHarnessRuntime> {
  const dirs = harnessDirectories(input.base, input.targetId);
  const maxTokens = input.maxTokens ?? FLINT_HARNESS_MAX_TOKENS;
  for (const dir of [dirs.config, dirs.data, dirs.state, dirs.cache]) await mkdir(dir, { recursive: true, mode: 0o700 });
  if (input.targetId === "pi") {
    // Pi expands "$NAME" in models.json apiKey values from its environment; a bare name would be sent literally.
    const text = piIsolatedModelsJson(input.endpoint, input.model, maxTokens, input.apiKey ? `$${PI_KEY_ENV}` : undefined);
    await writeFile(join(dirs.config, "models.json"), text, { mode: 0o600 });
    return { dirs, maxTokens, env: input.apiKey ? { [PI_KEY_ENV]: input.apiKey } : {} };
  }
  const guidancePath = join(dirs.config, "orvlet-tool-guidance.md");
  await writeFile(guidancePath, `${FLINT_TOOL_GUIDANCE_NOTE}\n`, { mode: 0o600 });
  return { dirs, maxTokens, guidancePath, env: {} };
}

export function usesOrvletHarnessFolders(targetId: string): boolean {
  return targetId === "pi" || targetId === "opencode";
}

/** The launch command; Pi and OpenCode get Orvlet-owned folders, the Flint request shape and the tool note. */
export async function buildLaunchCommandWithHarnessFolders(input: {
  base: string;
  target: AgentLauncherTarget;
  endpoint: NormalizedAgentLauncherEndpoint;
  model: string;
  apiKey?: string;
}) {
  const { base, target, endpoint, model, apiKey } = input;
  const common = { target, endpoint, model, mode: "launch" as const, ...(apiKey ? { apiKey } : {}) };
  if (!usesOrvletHarnessFolders(target.id)) return buildAgentLauncherCommand(common);
  const runtime = await prepareHarnessRuntime({ base, targetId: target.id as "pi" | "opencode", endpoint, model, ...(apiKey ? { apiKey } : {}) });
  const built = buildAgentLauncherCommand({
    ...common,
    harnessDirs: runtime.dirs,
    maxTokens: runtime.maxTokens,
    ...(runtime.guidancePath ? { guidancePath: runtime.guidancePath } : {}),
  });
  return { ...built, env: { ...built.env, ...runtime.env } };
}
