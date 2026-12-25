import {
  orvletMcpListResourcesParamsSchema,
  orvletMcpListResourcesResultSchema,
  type OrvletMcpListResourcesResult,
} from "@orvlet/shared";
import { parseParams, requireSession, type OrvletProtocolAgentServerContext } from "./server-types.js";

/** Host → CLI: resources and templates of one live session (specs/mcp-resources.md). */
export async function listMcpResources(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletMcpListResourcesResult> {
  const params = parseParams(orvletMcpListResourcesParamsSchema, rawParams);
  const record = requireSession(context, params.sessionId, { operation: "mcp.listResources" });
  if (!record.app.listMcpResources) return { resources: [], templates: [], errors: [] };
  const listing = await record.app.listMcpResources(params.serverName);
  // Bounded to the wire schema; descriptions and names are cut rather than rejected.
  return orvletMcpListResourcesResultSchema.parse({
    resources: listing.resources.slice(0, 2000).map((entry) => ({
      serverName: entry.serverName.slice(0, 256),
      uri: entry.uri.slice(0, 4096),
      ...(entry.name ? { name: entry.name.slice(0, 512) } : {}),
      ...(entry.title ? { title: entry.title.slice(0, 512) } : {}),
      ...(entry.description ? { description: entry.description.slice(0, 4096) } : {}),
      ...(entry.mimeType ? { mimeType: entry.mimeType.slice(0, 256) } : {}),
    })),
    templates: listing.templates.slice(0, 1000).map((entry) => ({
      serverName: entry.serverName.slice(0, 256),
      uriTemplate: entry.uriTemplate.slice(0, 4096),
      ...(entry.name ? { name: entry.name.slice(0, 512) } : {}),
      ...(entry.title ? { title: entry.title.slice(0, 512) } : {}),
      ...(entry.description ? { description: entry.description.slice(0, 4096) } : {}),
      ...(entry.mimeType ? { mimeType: entry.mimeType.slice(0, 256) } : {}),
    })),
    errors: listing.errors.slice(0, 200).map((entry) => ({
      serverName: entry.serverName.slice(0, 256),
      error: entry.error.slice(0, 1024),
    })),
  });
}
