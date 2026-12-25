// Browser-safe contract for the agent-requested secret store (row 3127, specs/agent-secret-requests.md).
// The MCP bridge card in the renderer stores the user's answer through this service on its own window's
// Host — the value crosses only the window's own service connection and never the bridge or Main. The
// surface is deliberately store-only: no member returns a stored value, so a caller of this channel
// cannot read a secret back. The Host implementation (packages/services/src/credential/secretRequests.ts,
// wired in node.ts) re-validates every parameter against the shared schema before storing.
import { ServiceChannels } from "@orvlet/shared";
import type { SecretRequestStoreParams, SecretRequestStoreResponse } from "@orvlet/shared/pasted-secrets";
import { createServiceDescriptor } from "../descriptors.js";

export interface ISecretRequestStoreService {
  /** Stores the user's answer and returns only what the agent may see: a reference, a path or a plain note. */
  store(params: SecretRequestStoreParams): Promise<SecretRequestStoreResponse>;
}

export const ISecretRequestStoreService = createServiceDescriptor<ISecretRequestStoreService>(ServiceChannels.SecretRequests);
