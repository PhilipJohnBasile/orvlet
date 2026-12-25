import {
  orvletProtocolMethods,
  orvletPluginsReferenceCatalogResultSchema,
  type OrvletPluginsReferenceCatalogParams,
} from "@orvlet/shared";
import type { OrvletProtocolClient } from "#src/orvlet-agent/orvletProtocolClient.js";

/** The old protocol is strictly tested; the new display field goes independent entrance, only -32601 Proof of the old Agent not supported. */
export async function requestPluginReferenceCatalog(
  client: Pick<OrvletProtocolClient, "request">,
  params: OrvletPluginsReferenceCatalogParams,
) {
  try {
    return await client.request(
      orvletProtocolMethods.pluginsReferenceCatalogWithCategory,
      params,
      orvletPluginsReferenceCatalogResultSchema,
    );
  } catch (error) {
    if (!(typeof error === "object" && error !== null && "code" in error && error.code === -32601))
      throw error;
    return client.request(
      orvletProtocolMethods.pluginsReferenceCatalog,
      params,
      orvletPluginsReferenceCatalogResultSchema,
    );
  }
}
