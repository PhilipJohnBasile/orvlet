// Plugin Reference to the conversation (@ Plugin capability hint)The core module.
export {
  extractPluginReferences,
  isValidPluginStableId,
  MAX_PLUGIN_REFERENCES_PER_TURN,
  type ExtractPluginReferencesResult,
} from "./references.js";
export {
  buildPluginReferenceCatalog,
  findPluginReferenceCatalogEntry,
} from "./catalog.js";
export {
  createKeyedInstructionStore,
  formatKeyedInstructionUpdate,
  MAX_KEYED_INSTRUCTION_BYTES,
  MAX_KEYED_INSTRUCTION_KEY_LENGTH,
  MAX_KEYED_INSTRUCTIONS_PER_PLUGIN,
  MAX_KEYED_INSTRUCTIONS_PER_SESSION,
  type KeyedInstructionStore,
  type KeyedInstructionUpdate,
} from "./keyed-instructions.js";
export {
  buildPluginReferenceReminderBody,
  MAX_PLUGIN_REFERENCE_MCP_SERVERS,
  MAX_PLUGIN_REFERENCE_REMINDER_BYTES,
  MAX_PLUGIN_REFERENCE_SKILLS,
  MAX_PLUGIN_REFERENCE_SUBAGENTS,
  type BuildPluginReferenceReminderInput,
  type BuildPluginReferenceReminderResult,
  type LivePluginMcpServer,
  type LivePluginSkill,
  type LivePluginSubagent,
  type PluginReferenceReminderDiagnostics,
  type PluginReferenceSkipReason,
} from "./reminder.js";
