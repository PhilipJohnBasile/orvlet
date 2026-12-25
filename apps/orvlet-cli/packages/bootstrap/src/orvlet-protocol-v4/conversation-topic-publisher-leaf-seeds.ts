import { ConversationTopicPublisherHelpersMethodContract } from "./conversation-topic-publisher-leaf-method-contract-helpers.js";
import type {
  SessionConfigSeed,
  SessionSubagentsSeed,
  SessionUsageSeed,
} from "./product-projection.js";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationTopicPublisherSeedsMethods extends ConversationTopicPublisherHelpersMethodContract {

  /** config Seed injection: direct change of projection initial value, immobility delta / Not in the event log ProductProjection.seedConfig. */
  override seedConfig(seed: SessionConfigSeed): void {
    this.projection.seedConfig(seed);
    this.wireSnapshotBytesUpperBound = this.measureWireSnapshotBytes(this.getWireSnapshot());
  }

  /** Sharing import tips is static read-only metadata, not entering delta/revision; can be hydration After the idempotent supplement. */
  override seedSharedContextImport(
    source: ConversationSnapshot["sharedContextImport"] | null | undefined,
  ): void {
    this.projection.seedSharedContextImport(source);
    this.wireSnapshotBytesUpperBound = this.measureWireSnapshotBytes(this.getWireSnapshot());
  }

  /** usage Seed Injection: Cold Recovery for Sustainable Use token The water cover transcript synthesized 0 occupation of place. */
  override seedUsage(seed: SessionUsageSeed): void {
    this.projection.seedUsage(seed);
    this.wireSnapshotBytesUpperBound = this.measureWireSnapshotBytes(this.getWireSnapshot());
  }

  /** Interrupted turn detected on cold hydration (specs/interrupted-turns.md); no delta. */
  override seedImportSync(importSync: ConversationSnapshot["importSync"]): void {
    this.projection.seedImportSync(importSync);
  }

  override seedInterruption(interruption: ConversationSnapshot["interruption"]): void {
    this.projection.seedInterruption(interruption);
    this.wireSnapshotBytesUpperBound = this.measureWireSnapshotBytes(this.getWireSnapshot());
  }

  /** cold hydration of store-verified subagent manifest, No, I’m not delta. */
  override seedSubagents(seed: SessionSubagentsSeed): void {
    this.projection.seedSubagents(seed);
    this.wireSnapshotBytesUpperBound = this.measureWireSnapshotBytes(this.getWireSnapshot());
  }
}
