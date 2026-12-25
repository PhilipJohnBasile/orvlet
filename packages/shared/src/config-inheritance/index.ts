/**
 * Config inheritance from other agent tools (specs/config-inheritance.md). Pure contract shared by
 * the Host (discovery and settings), the renderer (settings page) and the agent runtime (bundle and
 * scoped-rule matching).
 */
export * from "./schema.js";
export * from "./glob.js";
export * from "./injection-scan.js";
export * from "./resolve.js";
