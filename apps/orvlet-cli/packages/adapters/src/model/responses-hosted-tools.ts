// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Hosted Responses tools (specs/openai-responses-hosted-tools.md, row 1499). The user selects each
// hosted tool for an `openai-responses` provider (`api.hostedTools`); that selection is the consent
// for that tool and the only scope it may use (listed vector stores, already uploaded file ids).
// Nothing local is uploaded and local execution never moves to a provider container: the
// `HostedTool` tool (core) sends a request that carries exactly one hosted tool, built here.
import { openai } from "@ai-sdk/openai";
import type { HostedToolsGrant } from "@orvlet/contracts";
import type { ToolSet } from "ai";

export const HOSTED_TOOL_LOGICAL_NAME = "HostedTool";
export const HOSTED_TOOL_KINDS = ["web_search", "file_search", "code_interpreter", "image_generation"] as const;
export type HostedToolKind = (typeof HOSTED_TOOL_KINDS)[number];

interface HostedToolsConfig {
  readonly webSearch?: boolean;
  readonly fileSearch?: { readonly vectorStoreIds: readonly string[] } | null;
  readonly codeInterpreter?: { readonly fileIds?: readonly string[] } | null;
  readonly imageGeneration?: boolean;
  readonly background?: boolean;
}

/** The grant of a provider's API settings; only an `openai-responses` provider with a selection has one. */
export function hostedToolsGrantOf(api: { type?: string | null; hostedTools?: HostedToolsConfig | null } | null | undefined): HostedToolsGrant | undefined {
  if (api?.type !== "openai-responses" || !api.hostedTools) return undefined;
  const config = api.hostedTools;
  const grant: {
    webSearch?: boolean;
    fileSearch?: { vectorStoreIds: readonly string[] };
    codeInterpreter?: { fileIds?: readonly string[] };
    imageGeneration?: boolean;
    background?: boolean;
  } = {};
  if (config.webSearch === true) grant.webSearch = true;
  if (config.fileSearch && config.fileSearch.vectorStoreIds.length > 0) grant.fileSearch = { vectorStoreIds: [...config.fileSearch.vectorStoreIds] };
  if (config.codeInterpreter) grant.codeInterpreter = config.codeInterpreter.fileIds ? { fileIds: [...config.codeInterpreter.fileIds] } : {};
  if (config.imageGeneration === true) grant.imageGeneration = true;
  if (!grant.webSearch && !grant.fileSearch && !grant.codeInterpreter && !grant.imageGeneration) return undefined;
  if (config.background === true) grant.background = true;
  return Object.freeze(grant);
}

/** `createModel` input for the grant (empty when the provider has none). */
export function hostedToolsModelInput(api: Parameters<typeof hostedToolsGrantOf>[0]): { hostedTools?: HostedToolsGrant } {
  const grant = hostedToolsGrantOf(api);
  return grant ? { hostedTools: grant } : {};
}

/** Whether the grant allows this hosted tool. */
export function hostedToolAllowed(grant: HostedToolsGrant | undefined, kind: HostedToolKind): boolean {
  switch (kind) {
    case "web_search":
      return grant?.webSearch === true;
    case "file_search":
      return (grant?.fileSearch?.vectorStoreIds.length ?? 0) > 0;
    case "code_interpreter":
      return grant?.codeInterpreter !== undefined;
    case "image_generation":
      return grant?.imageGeneration === true;
  }
}

/**
 * The SDK tool for one hosted tool, scoped to the grant. The args come from the provider-native
 * contract the `HostedTool` handler builds from the same grant; anything outside it is refused.
 */
export function openAiHostedTool(args: Record<string, unknown>): ToolSet[string] {
  const kind = args.kind;
  switch (kind) {
    case "web_search":
      return openai.tools.webSearch({}) as ToolSet[string];
    case "file_search": {
      const ids = Array.isArray(args.vectorStoreIds) ? args.vectorStoreIds.filter((id): id is string => typeof id === "string") : [];
      if (ids.length === 0) throw new Error("File search needs at least one selected vector store.");
      return openai.tools.fileSearch({ vectorStoreIds: ids, maxNumResults: 8 }) as ToolSet[string];
    }
    case "code_interpreter": {
      const fileIds = Array.isArray(args.fileIds) ? args.fileIds.filter((id): id is string => typeof id === "string") : [];
      return openai.tools.codeInterpreter({ container: { fileIds } }) as ToolSet[string];
    }
    case "image_generation":
      return openai.tools.imageGeneration({ outputFormat: "png" }) as ToolSet[string];
    default:
      throw new Error(`Unknown hosted tool ${String(kind)}.`);
  }
}
