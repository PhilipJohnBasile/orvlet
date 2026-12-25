/**
 * Environment variable carrying the workspace identity into a spawned agent process. Workspace identity
 * is `workspaceIdentity?.trim() || workspacePath`; a path alone is not a remote identity.
 */
export const ORVLET_WORKSPACE_IDENTITY_ENV = "ORVLET_WORKSPACE_IDENTITY";
