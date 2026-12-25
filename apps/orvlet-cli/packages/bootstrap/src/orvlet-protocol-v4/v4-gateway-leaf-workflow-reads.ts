import { V4CapabilityUnsupportedError } from "./commands/handlers/interaction-background.js";
import { ConversationV4GatewayJournalReadsMethods } from "./v4-gateway-leaf-journal-reads.js";
import {
  type V4ConversationWorkflowRunArtifactDataResult,
  type V4ConversationWorkflowRunArtifactReadResult,
  type V4ConversationWorkflowRunArtifactsResult,
  type V4ConversationWorkflowRunNodeResultResult,
  type V4ConversationWorkflowRunWorkspaceResult,
  WORKFLOW_ARTIFACT_LIMITS,
  WORKFLOW_WORKSPACE_LIMITS,
  v4ConversationWorkflowRunArtifactDataParamsSchema,
  v4ConversationWorkflowRunArtifactDataResultSchema,
  v4ConversationWorkflowRunArtifactReadParamsSchema,
  v4ConversationWorkflowRunArtifactReadResultSchema,
  v4ConversationWorkflowRunArtifactsParamsSchema,
  v4ConversationWorkflowRunArtifactsResultSchema,
  v4ConversationWorkflowRunNodeResultParamsSchema,
  v4ConversationWorkflowRunNodeResultResultSchema,
  v4ConversationWorkflowRunWorkspaceParamsSchema,
  v4ConversationWorkflowRunWorkspaceResultSchema,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationV4GatewayWorkflowReadsMethods extends ConversationV4GatewayJournalReadsMethods {

  /**
   * workflow run of**User Product**The list.
   * and workflowRunEvents Same family: read-only, in a state of emergency, overtime and safe.
   *
   * ⚠ The term: here artifact It is a script `artifact.*` Published to the user, not run The top level
   * Returning value (the same name of the latter within the engine).
   *
   * Unknown runId Back list instead of error: one has been eliminated / Never existing run There is no product, this is one
   * Facts rather than failures — the same behavior to see the event log
   * over the border cursor of treatment.
   */
  override async workflowRunArtifacts(
    rawParams: unknown,
  ): Promise<V4ConversationWorkflowRunArtifactsResult> {
    const params = v4ConversationWorkflowRunArtifactsParamsSchema.parse(rawParams);
    if (!this.host.listDynamicWorkflowRunArtifacts) {
      throw new V4CapabilityUnsupportedError("listDynamicWorkflowRunArtifacts", params.sessionId);
    }
    await this.ensureHostRecordForJournalRead(params.sessionId);
    const artifacts = await this.host.listDynamicWorkflowRunArtifacts(params.sessionId, {
      runId: params.runId,
    });
    return v4ConversationWorkflowRunArtifactsResultSchema.parse({ artifacts: artifacts ?? [] });
  }

  /**
   * Pre-signal numbering side: feed for a product `report` Articles in page.
   *
   * `limit` of **lack of districts and shelter are all here** (the storage
   * layer is accurately fulfilled, never self-made page size or no longer
   * folded); `hasMore` photo workflowRunEvents more than one judgment — the
   * judgment is not that “this page is full.”
   * That will be exactly the number of articles limit Time errors, let the label double a page of data that does not exist.
   */
  override async workflowRunArtifactData(
    rawParams: unknown,
  ): Promise<V4ConversationWorkflowRunArtifactDataResult> {
    const params = v4ConversationWorkflowRunArtifactDataParamsSchema.parse(rawParams);
    if (!this.host.listDynamicWorkflowRunArtifactItems) {
      throw new V4CapabilityUnsupportedError(
        "listDynamicWorkflowRunArtifactItems",
        params.sessionId,
      );
    }
    await this.ensureHostRecordForJournalRead(params.sessionId);
    const limit = Math.max(
      1,
      Math.min(
        params.limit ?? WORKFLOW_ARTIFACT_LIMITS.defaultItemsPerPage,
        WORKFLOW_ARTIFACT_LIMITS.maxItemsPerPage,
      ),
    );
    const items = await this.host.listDynamicWorkflowRunArtifactItems(params.sessionId, {
      runId: params.runId,
      artifactId: params.artifactId,
      ...(params.afterSequence === undefined ? {} : { afterSequence: params.afterSequence }),
      // Take one for judgment hasMore; It does not enter the results page.
      limit: limit + 1,
    });
    const hasMore = items.length > limit;
    return v4ConversationWorkflowRunArtifactDataResultSchema.parse({
      items: hasMore ? items.slice(0, limit) : items,
      hasMore,
    });
  }

  /**
   * The content of the product,**by letter attachmentRead**: One time a piece,≤ 512 KiB (schema has been stuck limit of
   * The upper world,`nextOffset` for null Read to the end.
   *
   * **All permits on the host side**(The port is achieved: the run must belong to `sessionId` This session ∧ journal there is
   * `(artifactId, version)` of completed Well, then take it**on the way** uri Go to store Read: The web only does
   * Parameters and divisions — it is not journal, there should be no second
   * authorized judgment (two judgments each once, the same judgment) id
   * Later will be different explanations on the two floors) `undefined` = No version / Not yours run /
   * This is a block mark (no byte), the three to the calling party is the same business fact, here it is structured not found.
   *
   * `offset` Crossing the boundary is not a mistake: return to the empty blocks + `nextOffset: null`, The same form as the end of reading.
   */
  override async workflowRunArtifactRead(
    rawParams: unknown,
  ): Promise<V4ConversationWorkflowRunArtifactReadResult> {
    const params = v4ConversationWorkflowRunArtifactReadParamsSchema.parse(rawParams);
    if (!this.host.readDynamicWorkflowRunArtifact) {
      throw new V4CapabilityUnsupportedError("readDynamicWorkflowRunArtifact", params.sessionId);
    }
    await this.ensureHostRecordForJournalRead(params.sessionId);
    const artifact = await this.readWorkflowArtifactPayload(params);
    const totalBytes = artifact.bytes.byteLength;
    const start = Math.min(params.offset, totalBytes);
    const end = Math.min(start + params.limit, totalBytes);
    const chunk = artifact.bytes.subarray(start, end);
    return v4ConversationWorkflowRunArtifactReadResultSchema.parse({
      dataBase64: Buffer.from(chunk).toString("base64"),
      mediaType: artifact.mediaType,
      totalBytes,
      nextOffset: end < totalBytes ? end : null,
    });
  }

  /**
   * workspace transcript The list: One run of
   * `files.*` / `git.*` / `world.run` Not with the original text.
   *
   * The hosts return `undefined`(Unknown run / Not yours run)Get an empty list instead of a mistake: the same attitude as the product list,
   * Authorization constraints also require avoiding leaking unauthorized partial targets. maxNodes truncates with truncated: true.
   * I run three thousand times in one circle `world.run` of run You shouldn’t put the side plate on.
   */
  override async workflowRunWorkspace(
    rawParams: unknown,
  ): Promise<V4ConversationWorkflowRunWorkspaceResult> {
    const params = v4ConversationWorkflowRunWorkspaceParamsSchema.parse(rawParams);
    if (!this.host.listDynamicWorkflowRunWorkspaceNodes) {
      throw new V4CapabilityUnsupportedError(
        "listDynamicWorkflowRunWorkspaceNodes",
        params.sessionId,
      );
    }
    await this.ensureHostRecordForJournalRead(params.sessionId);
    const nodes =
      (await this.host.listDynamicWorkflowRunWorkspaceNodes(params.sessionId, {
        runId: params.runId,
      })) ?? [];
    const truncated = nodes.length > WORKFLOW_WORKSPACE_LIMITS.maxNodes;
    return v4ConversationWorkflowRunWorkspaceResultSchema.parse({
      nodes: truncated ? nodes.slice(0, WORKFLOW_WORKSPACE_LIMITS.maxNodes) : nodes,
      ...(truncated ? { truncated: true } : {}),
    });
  }

  /**
   * Body of a workspace node, press `maxBytes` The limit is limited (the limit and the limit are limited) resultMaxBytes, and here).
   * All permits are on the host side; the host returns `undefined` = No of these nodes / Not yours run / not world Go to one
   * Structured not found.
   */
  override async workflowRunNodeResult(
    rawParams: unknown,
  ): Promise<V4ConversationWorkflowRunNodeResultResult> {
    const params = v4ConversationWorkflowRunNodeResultParamsSchema.parse(rawParams);
    if (!this.host.readDynamicWorkflowRunNodeResult) {
      throw new V4CapabilityUnsupportedError("readDynamicWorkflowRunNodeResult", params.sessionId);
    }
    await this.ensureHostRecordForJournalRead(params.sessionId);
    const maxBytes = Math.max(
      1,
      Math.min(
        params.maxBytes ?? WORKFLOW_WORKSPACE_LIMITS.resultMaxBytes,
        WORKFLOW_WORKSPACE_LIMITS.resultMaxBytes,
      ),
    );
    const result = await this.host.readDynamicWorkflowRunNodeResult(params.sessionId, {
      runId: params.runId,
      siteId: params.siteId,
      ordinal: params.ordinal,
      maxBytes,
    });
    if (result === undefined) {
      throw new Error(
        `fault.workflowRunNodeResult.notFound: ${params.runId}/${params.siteId}@${params.ordinal}`,
      );
    }
    return v4ConversationWorkflowRunNodeResultResultSchema.parse(result);
  }

  /**
   * A product version**The whole**byte, with cache.
   *
   * The port `readArtifact` It returns the whole byte, and
   * `workflowRunArtifactRead` is **parts** the query — no, cache, one 20 MiB
   * of PDF by 512 KiB
   * The point 40 The whole document will be removed from store read 40 and again ( 800 MiB of I/O), And every piece must go back again
   * journal The authorized chain.`attachmentRead` It has been in the table, and here it is used again {@link BinaryReadCacheEntry}
   * Arguments on the two families sharing a table).
   *
   * The cache is **promise Not the result**, And before the start it is written in the table: the multi-blocks that are jointly captured are therefore shared
   * Read at the same time, instead of each starts once and again and each writes once and again.
   *
   * The authorization is not overlooked because of the cache: the key has `sessionId`, while `sessionId` It is the authorized chain of the port
   * (run of parentSessionId it must be equal to the object — changing one
   * session is another key, and it must be re-referred
   * Take the port once. Session destruction press `sessionId` The whole piece is cleaned, the same rules as the attachment.
   *
   * The hosts return `undefined`(Not yours run / No version / It’s a sign here**Getting wrong**Instead of being cache:
   * The existing catch The section deletes the article, then one"Read a bit early, read a bit early"The competition will not be
   * Dirty cache is dead 30 The second.
   */
  protected override readWorkflowArtifactPayload(params: {
    sessionId: string;
    runId: string;
    artifactId: string;
    version: number;
  }): Promise<{ bytes: Uint8Array; mediaType: string }> {
    const now = this.now();
    this.pruneBinaryReadCache(now);
    // The first label `dwfart`: Share the same table with the attachment preview, by the first section of the isolation (see BinaryReadCacheEntry).
    const key = `dwfart\u0000${params.sessionId}\u0000${params.runId}\u0000${params.artifactId}\u0000${params.version}`;
    const cached = this.binaryReadCache.get(key);
    if (cached) {
      cached.accessedAt = now;
      return cached.payload;
    }

    const payload = this.host.readDynamicWorkflowRunArtifact!(params.sessionId, {
      runId: params.runId,
      artifactId: params.artifactId,
      version: params.version,
    })
      .then((artifact) => {
        if (artifact === undefined) {
          throw new Error(
            `fault.workflowRunArtifactRead.notFound: ${params.runId}/${params.artifactId}@${params.version}`,
          );
        }
        const current = this.binaryReadCache.get(key);
        if (current) {
          current.bytes = artifact.bytes.byteLength;
          this.binaryReadCacheBytes += artifact.bytes.byteLength;
          this.pruneBinaryReadCache(this.now());
        }
        // contentType In the table mediaType The word; the value is still journal The one in the record
        // (UI The accurate matching contract of the rendering division), not store Re-touched by the name of the document.
        return { bytes: artifact.bytes, mediaType: artifact.contentType };
      })
      .catch((error: unknown) => {
        this.deleteBinaryReadCacheEntry(key);
        throw error;
      });
    this.binaryReadCache.set(key, {
      sessionId: params.sessionId,
      accessedAt: now,
      bytes: null,
      payload,
    });
    return payload;
  }
}
