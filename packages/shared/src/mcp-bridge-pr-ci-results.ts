// Runtime-validated MCP bridge result schemas for the 18-tool Agent PR, CI, Stack-Merge &
// Review-Guide toolkit (specs/agent-pr-ci-mcp-tools.md). Split from mcp-bridge-pr-ci.ts for modularity.
import { z } from "zod";
import { PR_CI_CI_LOG_MAX_CHECKS } from "./pr-ci-mcp.js";

const prStateSchema = z.enum(["open", "closed", "merged"]);

const prIdentityShape = {
  host: z.string().max(255),
  repository: z.string().max(256),
  number: z.number().int().nonnegative(),
  url: z.string().max(2048),
};

const repoNumbersGroupSchema = z
  .object({
    host: z.string().max(255),
    repository: z.string().max(256),
    numbers: z.array(z.number().int().positive()),
  })
  .strict();

const readCommentSchema = z
  .object({
    author: z.string().max(256).nullable(),
    body: z.string(),
    createdAt: z.string().max(128),
  })
  .strict();

const prCheckRunSchema = z
  .object({
    name: z.string().max(512),
    workflow: z.string().max(512).nullable(),
    state: z.enum(["pass", "fail", "pending", "skipping", "cancel"]),
    link: z.string().max(2048).nullable(),
    startedAt: z.string().max(128).nullable(),
    completedAt: z.string().max(128).nullable(),
    description: z.string().max(4096).nullable(),
  })
  .strict();

const reviewGuideRunSchema = z
  .object({
    runId: z.string().max(128),
    headSha: z.string().max(64),
    status: z.enum(["running", "failed"]),
    startedAt: z.string().max(128),
    finishedAt: z.string().max(128).optional(),
    error: z.string().max(1000).optional(),
  })
  .strict();

const reviewGuideSchema = z
  .object({
    version: z.literal(1),
    number: z.number().int().positive(),
    repository: z.object({ host: z.string(), owner: z.string(), repo: z.string() }).strict(),
    headSha: z.string(),
    baseRefName: z.string(),
    headRefName: z.string(),
    layer: z.boolean(),
    generatedAt: z.string(),
    instructions: z.string(),
    summary: z.string(),
    stops: z.array(
      z
        .object({
          id: z.string(),
          file: z.string(),
          startLine: z.number().int(),
          endLine: z.number().int(),
          title: z.string(),
          body: z.string(),
          excerpt: z.array(z.string()),
        })
        .strict(),
    ),
    lookClosely: z.array(
      z
        .object({
          id: z.string(),
          file: z.string(),
          line: z.number().int(),
          title: z.string(),
          body: z.string(),
          excerpt: z.array(z.string()),
        })
        .strict(),
    ),
    mechanical: z.array(
      z
        .object({
          id: z.string(),
          title: z.string(),
          body: z.string(),
          files: z.array(z.string()),
        })
        .strict(),
    ),
    files: z.array(z.string()),
    omittedResolvedConversations: z.number().int().nonnegative(),
  })
  .strict();

export const mcpBridgePrCiResultSchemas = {
  "pr.read": z
    .object({
      ...prIdentityShape,
      title: z.string().max(512),
      state: prStateSchema,
      isDraft: z.boolean(),
      author: z.string().max(256).nullable(),
      headBranch: z.string().max(1024),
      baseBranch: z.string().max(1024),
      headSha: z.string().max(64).nullable(),
      mergeability: z.string().max(64).nullable(),
      mergeStateStatus: z.string().max(64).nullable(),
      reviewDecision: z.string().max(64).nullable(),
      checks: z
        .object({
          passed: z.number().int().nonnegative(),
          pending: z.number().int().nonnegative(),
          failed: z.array(z.string().max(512)),
          incomplete: z.literal(true).optional(),
        })
        .strict(),
      unresolvedThreads: z.number().int().nonnegative(),
      unresolvedThreadsTruncated: z.literal(true).optional(),
      body: z.string().optional(),
      bodyTruncated: z.literal(true).optional(),
      checkRuns: z.array(prCheckRunSchema).optional(),
      conversation: z
        .object({
          reviewThreads: z.array(
            z
              .object({
                id: z.string(),
                path: z.string(),
                line: z.number().int().nullable(),
                isResolved: z.boolean(),
                isOutdated: z.boolean(),
                comments: z.array(readCommentSchema),
                moreComments: z.boolean(),
              })
              .strict(),
          ),
          comments: z.array(
            z
              .object({
                id: z.string(),
                author: z.string().nullable(),
                body: z.string(),
                createdAt: z.string(),
              })
              .strict(),
          ),
          truncated: z.boolean(),
          nextCursor: z.string().nullable(),
        })
        .strict()
        .optional(),
      diff: z
        .object({
          patch: z.string(),
          truncated: z.boolean(),
          nextCursor: z.string().nullable(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  "pr.list": z
    .object({
      pullRequests: z.array(
        z
          .object({
            number: z.number().int().positive(),
            title: z.string(),
            url: z.string(),
            author: z.string().nullable(),
            headBranch: z.string(),
            baseBranch: z.string(),
            state: prStateSchema,
            isDraft: z.boolean(),
            reviewDecision: z.string().nullable(),
            updatedAt: z.string().nullable(),
          })
          .strict(),
      ),
      truncated: z.boolean(),
      nextCursor: z.string().nullable(),
    })
    .strict(),
  "pr.create": z
    .object({
      ...prIdentityShape,
      created: z.boolean(),
      pushed: z.boolean().optional(),
    })
    .strict(),
  "pr.update": z.object(prIdentityShape).strict(),
  "pr.respond": z
    .object({
      ...prIdentityShape,
      replied: z.boolean(),
      resolved: z.boolean().nullable(),
    })
    .strict(),
  "pr.review": z
    .object({
      ...prIdentityShape,
      reviewId: z.number().int().nonnegative().optional(),
      reviewState: z.string().max(64).optional(),
    })
    .strict(),
  "pr.merge": z
    .object({
      ...prIdentityShape,
      state: prStateSchema,
      headSha: z.string().max(64),
      autoMergeEnabled: z.boolean().optional(),
      stackResult: z
        .object({
          complete: z.boolean(),
          layers: z.array(
            z
              .object({
                number: z.number().int().positive(),
                role: z.enum(["merge", "rebase"]),
                action: z.enum(["merged", "queued", "failed", "skipped", "rebased"]),
                message: z.string(),
              })
              .strict(),
          ),
        })
        .strict()
        .optional(),
    })
    .strict(),
  "ci.logs": z
    .object({
      ...prIdentityShape,
      checks: z
        .array(
          z
            .object({
              name: z.string().max(512),
              url: z.string().max(2048).nullable(),
              log: z.string().nullable(),
              truncated: z.boolean(),
              detail: z.string().max(1000).nullable(),
            })
            .strict(),
        )
        .max(PR_CI_CI_LOG_MAX_CHECKS),
    })
    .strict(),
  "ci.rerun": z
    .object({
      ...prIdentityShape,
      checks: z.array(
        z
          .object({
            name: z.string().max(512),
            rerun: z.boolean(),
            detail: z.string().max(1000).nullable(),
          })
          .strict(),
      ),
    })
    .strict(),
  "pr.guides.write": z
    .object({
      guides: z.array(
        z
          .object({
            ...prIdentityShape,
            outcome: z.enum(["started", "running", "failed"]),
            detail: z.string().max(1000).nullable(),
          })
          .strict(),
      ),
    })
    .strict(),
  "pr.guides.read": z
    .object({
      ...prIdentityShape,
      guide: reviewGuideSchema.nullable(),
      run: reviewGuideRunSchema.nullable(),
      currentHeadSha: z.string().max(64).nullable(),
      stale: z.boolean(),
      staleIds: z.array(z.string()),
    })
    .strict(),
  "pr.link": z.object({ ...prIdentityShape, alreadyLinked: z.boolean() }).strict(),
  "pr.linkBatch": z
    .object({
      linked: z.array(repoNumbersGroupSchema),
      alreadyLinked: z.array(repoNumbersGroupSchema),
      linkedCount: z.number().int().nonnegative(),
      invalidUrls: z.array(z.string()).optional(),
    })
    .strict(),
  "pr.unlink": z
    .object({
      host: z.string().max(255),
      repository: z.string().max(256),
      number: z.number().int().positive(),
      wasLinked: z.boolean(),
    })
    .strict(),
  "pr.unlinkByState": z
    .object({
      unlinked: z.array(
        z
          .object({
            host: z.string().max(255),
            repository: z.string().max(256),
            state: prStateSchema,
            numbers: z.array(z.number().int().positive()),
          })
          .strict(),
      ),
      unlinkedCount: z.number().int().nonnegative(),
      remaining: z.number().int().nonnegative(),
    })
    .strict(),
  "pr.links.list": z
    .object({
      pullRequests: z.array(
        z
          .object({
            ...prIdentityShape,
            source: z.enum(["detected", "manual"]),
            watching: z.boolean(),
            state: prStateSchema,
            title: z.string().nullable(),
            headBranch: z.string().nullable(),
            baseBranch: z.string().nullable(),
            stack: z
              .object({
                kind: z.literal("derived"),
                position: z.number().int().positive(),
                size: z.number().int().positive(),
              })
              .strict()
              .nullable(),
          })
          .strict(),
      ),
      chains: z.array(
        z
          .object({
            kind: z.literal("derived"),
            numbers: z.array(z.number().int().positive()),
          })
          .strict(),
      ),
      nextCursor: z.string().nullable(),
    })
    .strict(),
  "pr.watch": z
    .object({
      ...prIdentityShape,
      watching: z.boolean(),
      wasWatching: z.boolean(),
      state: z.enum(["merged", "closed"]).optional(),
      next: z.string().max(500).optional(),
    })
    .strict(),
  "pr.unwatch": z
    .object({
      ...prIdentityShape,
      watching: z.boolean(),
      wasWatching: z.boolean(),
    })
    .strict(),
} as const;
