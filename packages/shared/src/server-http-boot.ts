/**
 * Zero-Zod lightweight boot exports for @orvlet/server HTTP bootstrap (MAC-20 / MAC-22).
 * Importing this subpath avoids evaluating @orvlet/shared's validation schema graph before
 * the HTTP loopback server binds its port and serves static workbench assets.
 */
export const SERVER_REMOTE_PROTOCOL_VERSION = 1;
export { ORVLET_VERSION } from "./version.js";
export { formatLogPrefix } from "./log-format.js";
export { ORVLET_SERVER_AUTH_TOKEN_ENV_KEY } from "./runtimeEnv.js";
export { ServiceChannels, ORVLET_RPC_HOST_CAPABILITY_HEADER } from "./channels.js";
export { isRemoteWorkspaceIdentity, parseRemoteWorkspaceIdentity } from "./remote-workspace-identity.js";
export { resolveWorkspaceKey } from "./workspace-key.js";
