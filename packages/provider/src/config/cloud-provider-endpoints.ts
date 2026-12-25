// Endpoint URL helpers for Bedrock and Vertex AI providers (specs/cloud-provider-credentials.md,
// "Endpoint formats"). The stored base URL stays the single source of truth; these helpers only
// compose it from what the user typed and read it back for the card.

import type { ProviderApiType } from "./provider-config.js";
import { AWS_REGION_PATTERN } from "./provider-data-schema.js";

const VERTEX_REGION_PATTERN = /^(?:global|[a-z]+(?:-[a-z]+)*\d+)$/u;
const VERTEX_PROJECT_PATTERN = /^[a-z][a-z0-9-]{4,61}[a-z0-9]$/u;

/** `https://bedrock-runtime.<region>.amazonaws.com`, or undefined for an invalid region. */
export function bedrockRuntimeBaseUrl(region: string): string | undefined {
  const value = region.trim();
  return AWS_REGION_PATTERN.test(value) ? `https://bedrock-runtime.${value}.amazonaws.com` : undefined;
}

/** The region of a regional Bedrock runtime URL, or undefined for any other URL. */
export function bedrockRegionFromBaseUrl(baseUrl: string | null | undefined): string | undefined {
  if (!baseUrl) return undefined;
  const match = /^https:\/\/bedrock-runtime(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com\/?$/u.exec(baseUrl.trim());
  return match && AWS_REGION_PATTERN.test(match[1]!) ? match[1] : undefined;
}

export function isVertexProjectId(project: string): boolean {
  return VERTEX_PROJECT_PATTERN.test(project.trim());
}

export function isVertexRegion(region: string): boolean {
  return VERTEX_REGION_PATTERN.test(region.trim());
}

/**
 * The Vertex AI base URL for a project and region. Chat Completions requests use Vertex's
 * OpenAI-compatible endpoint below it; Anthropic Messages requests use the publisher path.
 */
export function vertexBaseUrl(
  project: string,
  region: string,
  apiType: ProviderApiType,
): string | undefined {
  const p = project.trim();
  const r = region.trim();
  if (!isVertexProjectId(p) || !isVertexRegion(r)) return undefined;
  const host = r === "global" ? "aiplatform.googleapis.com" : `${r}-aiplatform.googleapis.com`;
  const base = `https://${host}/v1/projects/${p}/locations/${r}`;
  return apiType === "openai-chat-completions" ? `${base}/endpoints/openapi` : base;
}

/** Project and region of a Vertex AI base URL, or undefined for any other URL. */
export function vertexProjectAndRegion(
  baseUrl: string | null | undefined,
): { project: string; region: string } | undefined {
  if (!baseUrl) return undefined;
  const match =
    /^https:\/\/(?:[a-z0-9-]+-)?aiplatform\.googleapis\.com\/v1\/projects\/([^/]+)\/locations\/([^/]+)(?:\/endpoints\/openapi)?\/?$/u.exec(
      baseUrl.trim(),
    );
  return match ? { project: match[1]!, region: match[2]! } : undefined;
}
