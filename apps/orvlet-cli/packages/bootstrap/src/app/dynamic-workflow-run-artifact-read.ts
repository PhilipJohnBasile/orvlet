// ============================================================
// The user-facing product bytes read back (implementation of DynamicWorkflowRunPort.readArtifact)
// ============================================================
//
// ⚠ Note: here artifact is the product published to the **user** by the script `artifact.*` (journal
// `kind = "artifact"` and **not** the engine-internal `RunSettlement.artifact` (note: the value is reversed
// exposed on the port as `output` / `result`).
//
// split out of dynamic-workflow-run-service.ts (that file exceeds max-lines and is no longer counted toward the debt,
// as with the driver, the publish route was split into workflow-artifact-publish.ts for the same reason: read one byte
// Go to “License” → positioning → store"Three steps, each step with a discipline that must be written down.
//
// **authorized chain** (same discipline as attachmentRead:
//
//   Called by the caller (runId, artifactId, version)
//        │
//        ├─① Does runId exist in dwf_run? no ⇒ undefined
//        ├─② Does parent_session_id == this service's parent session? ⇒ undefined
//        ├─③ Is (artifactId, version) completed in journal? No ⇒ undefined
//        │    artifact Well to?
//        ├─④ Does the record have a uri? No? (no preset sign) No ⇒ undefined
//        └─⑤ Take it **on the way** and read from the store via uri
//
// The second ⑤ The steps are all important: renderer came to id Only used**in journal and checked**, It is never a direct path.
// Any step failure is back undefined not to make mistakes — "No version, not yours run" "This is a sign.”
// The calling party is the same business fact (the network is a percentage) not found), Separating them will only tell a superpowered caller
// I guess which half is right.

import type {
  DynamicWorkflowRunArtifactBytes,
  ToolArtifactStorePort,
} from "@orvlet/contracts";
import type { JournalStorePort } from "@orvlet/dynamic-workflow";

import {
  artifactRowId,
  supportsArtifactReads,
} from "./dynamic-workflow-run-artifact-queries.js";

interface WorkflowArtifactReadDeps {
  journal: JournalStorePort;
  /** The Father’s Meeting (= this app Authorization of the chain ② The step is compared to the object. */
  parentSessionId: string;
  /**
   * The House of the Beatles.**Optional**: pure replay / none store The installation does not get the bits, this time the whole reading is absent
   * (and driver Side of `ArtifactStoreUnavailable` It is two manifestations of the same assembly facts).
   */
  artifactStore?: ToolArtifactStorePort;
}

/**
 * Read the full bytes of an artifact version. A partial request to the network gateway (≤ 512 KiB here) returns the whole part again — the upper limit is
 * 20 MiB, same as attachments; compared to "read once, authorize once", it cuts the authorization chain into block cycles
 * and lets each piece go back to journal again.
 */
export async function readWorkflowArtifactBytes(
  deps: WorkflowArtifactReadDeps,
  runId: string,
  artifactId: string,
  version: number,
): Promise<DynamicWorkflowRunArtifactBytes | undefined> {
  const store = deps.artifactStore;
  // Secondary read is **selected members**: not bringing it store do not return to the text and read the code — that is exactly
  // Recorded in ToolBinaryArtifactReadResult The one above bug (office The documents are utf8 Decoding is damaged).
  if (store?.readToolResultBinaryArtifact === undefined) return undefined;

  // ①②: run Exists and belongs to this session. getRun On the engine port, no internal capacity detection is required.
  const run = deps.journal.getRun(runId);
  if (run === undefined) return undefined;
  // parent_session_id for NULL The Old Man**Not to leave**: Design requests sessionId Equal to that run of
  // parentSessionId, while NULL this means that nothing can be compared — "No judgment is not a judgment.”
  if (run.parentSessionId === undefined || run.parentSessionId !== deps.parentSessionId) {
    return undefined;
  }

  // ③④: in journal Take that line, take it on uri.
  const located = locateArtifactVersion(deps.journal, runId, artifactId, version);
  if (located === undefined) return undefined;

  // ⑤: Only to touch here store, And to feed it is**on the way** uri.
  const result = await store.readToolResultBinaryArtifact({ uri: located.uri });
  return {
    bytes: result.bytes,
    // contentType take **journal Recorded**The value rather than the value store The document is written in the record:
    // driver According to the extension list,`opts.contentType` The one that can be covered UI Dividing the renderer
    // accurately matching the contract. store The presumption is only accepted 8 The extension of the name will allow it to `.csv` becoming application/json.
    contentType: located.contentType ?? result.contentType,
  };
}

/**
 * in journal Find in `(artifactId, version)` The one **completed** artifact Go, and take it out
 * `uri` and `contentType`.
 *
 * Only recognize completed: Failed publication is unrecognized id / Type of / The version, its `result` It is empty,
 * I will only take one undefined of uri No. No. No record of the pre-set `uri`(It has no bits, its data is
 * journal the labels report and — they are also blocked here, the caller gets undefined.
 */
function locateArtifactVersion(
  journal: JournalStorePort,
  runId: string,
  artifactId: string,
  version: number,
): { uri: string; contentType?: string } | undefined {
  if (!supportsArtifactReads(journal)) return undefined;
  for (const row of journal.listArtifactRows(runId)) {
    if (row.status !== "completed") continue;
    if (artifactRowId(row) !== artifactId) continue;
    const record = row.result;
    if (record === null || typeof record !== "object" || Array.isArray(record)) continue;
    const fields = record as Record<string, unknown>;
    if (fields.version !== version) continue;
    const uri = typeof fields.uri === "string" && fields.uri.length > 0 ? fields.uri : undefined;
    if (uri === undefined) return undefined;
    const contentType =
      typeof fields.contentType === "string" && fields.contentType.length > 0
        ? fields.contentType
        : undefined;
    return { uri, ...(contentType === undefined ? {} : { contentType }) };
  }
  return undefined;
}
