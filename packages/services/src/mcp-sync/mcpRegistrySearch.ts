import {
  buildMcpRegistrySearchUrl,
  parseMcpRegistrySearchResponse,
  type McpRegistrySearchRequest,
  type McpRegistrySearchResult,
} from "@orvlet/shared";

const REGISTRY_TIMEOUT_MS = 20_000;
const REGISTRY_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/**
 * One explicit, user-initiated MCP Registry search (specs/plugin-sources.md). There are no retries,
 * no caching and no background refresh; redirects to another host are refused.
 */
export async function searchMcpRegistry(
  fetchImpl: typeof fetch,
  request: McpRegistrySearchRequest,
): Promise<McpRegistrySearchResult> {
  const url = buildMcpRegistrySearchUrl(request);
  const response = await fetchImpl(url, {
    headers: { accept: "application/json" },
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`MCP Registry search failed: HTTP ${response.status}`);
  }
  const declaredLength = Number(response.headers.get("content-length") ?? "0");
  if (declaredLength > REGISTRY_MAX_RESPONSE_BYTES) {
    throw new Error("MCP Registry response is too large");
  }
  const text = await response.text();
  if (text.length > REGISTRY_MAX_RESPONSE_BYTES) {
    throw new Error("MCP Registry response is too large");
  }
  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    throw new Error("MCP Registry returned invalid JSON");
  }
  try {
    return parseMcpRegistrySearchResponse(body);
  } catch {
    throw new Error("MCP Registry returned an unexpected response");
  }
}
