import type { SqliteMigration } from "./migration-types.js";
import { SESSION_SCHEMA_MIGRATIONS } from "./migrations/session-schema.js";
import { USAGE_SCHEMA_MIGRATIONS } from "./migrations/usage-schema.js";
import { INPUT_WORKFLOW_SCHEMA_MIGRATIONS } from "./migrations/input-workflow-schema.js";
import { SECURITY_COST_SCHEMA_MIGRATIONS } from "./migrations/security-cost-schema.js";

export const SQLITE_MIGRATIONS: readonly SqliteMigration[] = [
  ...SESSION_SCHEMA_MIGRATIONS,
  ...USAGE_SCHEMA_MIGRATIONS,
  ...INPUT_WORKFLOW_SCHEMA_MIGRATIONS,
  ...SECURITY_COST_SCHEMA_MIGRATIONS,
];
