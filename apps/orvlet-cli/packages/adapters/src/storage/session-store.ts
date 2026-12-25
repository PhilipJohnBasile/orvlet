export {
  createSqliteSessionStore,
  getDefaultSessionDbPath,
  openStartupSqliteSessionStore,
  SqliteSessionStore,
} from "./session-store/sqlite-session-store.js";
export { createDwfJournalStore } from "./session-store/repositories/dwf-journal.js";
// Runtime types of internal storage adapters, not contracts: they just forward the type.
// (dwf_run rows + timestamps), not cross-boundary tool loading; and bootstrap depends on @orvlet/adapters,
// The narrow capability-detection interface can therefore reuse this signature directly, without re-copying it on the host side (copying it again would cause drift).
export type {
  DwfArtifactItem,
  DwfArtifactItemsQuery,
  DwfListRunsQuery,
  DwfNodeStatusCounts,
  DwfRunIntrospectionQueries,
} from "./session-store/repositories/dwf-journal.js";
export type {
  DwfRunDetailRow,
  DwfRunListItem,
  DwfRunSessionListItem,
  DwfRunSessionRow,
  DwfRunTimestamps,
  DwfWorldNodeRow,
} from "./session-store/repositories/dwf-journal-codecs.js";
export { SqliteSessionMigrationError } from "./session-store/errors.js";
export type {
  SqliteSessionMigrationErrorKind,
  SqliteSessionMigrationErrorOptions,
} from "./session-store/errors.js";
export type {
  SessionStoreDebugCounts,
  SqliteSessionStoreOptions,
} from "./session-store/options.js";

export type { AsyncSqliteMigrationOptions, SqliteMigrationProgress } from "./session-store/migration-runner.js";

// Audit log (specs/audit-log.md): the Host hands the signing key (or, for a Secure Enclave key, its
// public key and signatures) over on request.
export {
  auditEntryHash,
  auditKeyId,
  auditPublicKeyDer,
  setAuditHeadListener,
  setAuditSigningKeyProvider,
  verifyAuditEntrySignature,
} from "./session-store/repositories/audit-log.js";

// Encrypted local storage (specs/encrypted-storage.md): the Host hands the key over on request.
export {
  registerStorageKey,
  setStorageKeyProvider,
} from "./session-store/content-cipher.js";
