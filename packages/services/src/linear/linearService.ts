// The Local Host's Linear service (specs/linear-issue-tasks.md): key custody in the encrypted
// credential store, issue reads for the Issue task dialog, task links and confirmed status
// comments, and the read that a scheduled Linear label trigger asks for.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import type { AutomationLinearIssueSummary } from "@orvlet/shared";
import {
  linearAccountCredentialKey,
  LINEAR_API_KEY_PATTERN,
  LINEAR_IDENTIFIER_PATTERN,
  LINEAR_INSTRUCTION_MAX_CHARS,
  LINEAR_TEST_API_URL_ENV,
  linearStatusDraftSchema,
  linearTaskLinkInputSchema,
  linearTaskLinkKey,
  linearTaskSourceSchema,
  linearTaskTargetSchema,
  type LinearStatusDraft,
  type LinearTaskLink,
  type LinearTaskTarget,
} from "@orvlet/shared/linear-issues";
import type { ICredentialService } from "../credential/credential.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import type { ILinearService } from "./linear.js";
import {
  createLinearClient,
  draftLinearStatusComment,
  LINEAR_GRAPHQL_ENDPOINT,
  LinearApiError,
  linearStatusDraftDigest,
  postConfirmedLinearComment,
  verifyLinearIssueForTask,
  type LinearClient,
} from "./linearIssues.js";

const logger = createServiceLogger("linear");
const LINK_LIMIT = 200;
const ISSUED_DRAFT_LIMIT = 50;
const NO_KEY = "Save a Linear API key in Settings → Connectors → Linear first.";
const OFFLINE = "Work offline is on. Turn it off to reach Linear.";

let warnedEndpoint: string | undefined;

/** Linear's endpoint, or the loopback stand-in of `ORVLET_LINEAR_TEST_API_URL` (tests only). */
export function resolveLinearEndpoint(env: Record<string, string | undefined> = process.env): string {
  const raw = env[LINEAR_TEST_API_URL_ENV]?.trim();
  if (!raw) return LINEAR_GRAPHQL_ENDPOINT;
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" && /^(?:127\.0\.0\.1|localhost|\[::1\])$/u.test(url.hostname) && !url.search && !url.hash) {
      return url.toString();
    }
  } catch {
    // reported below
  }
  if (warnedEndpoint !== raw) {
    warnedEndpoint = raw;
    logger.warn(undefined, `${LINEAR_TEST_API_URL_ENV} is ignored: it must be an http:// URL on 127.0.0.1, localhost or [::1].`);
  }
  return LINEAR_GRAPHQL_ENDPOINT;
}

const storedLinkSchema = z
  .object({
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.string().min(1).max(8192).optional(),
    issueId: z.string().min(1).max(64),
    identifier: z.string().regex(LINEAR_IDENTIFIER_PATTERN),
    url: z.string().url().max(2048),
    branch: z.string().max(300).optional(),
    source: linearTaskSourceSchema,
    createdAt: z.number().int().nonnegative(),
    comment: z.object({ id: z.string().min(1).max(200), url: z.string().max(2048).optional(), postedAt: z.number().int().nonnegative() }).strict().optional(),
    dismissedAt: z.number().int().nonnegative().optional(),
  })
  .strict();

function plainError(error: unknown): Error {
  // Linear errors are already English and free of the key and of Linear's own text.
  if (error instanceof LinearApiError) return new Error(error.message);
  return error instanceof Error ? error : new Error(String(error));
}

export interface LinearServiceDeps {
  /** The Host's own credential service (not the renderer-filtered one). */
  credentials: ICredentialService;
  fetch?: typeof fetch;
  isOffline?: () => Promise<boolean>;
  /** `<data root>/linear`. */
  directory: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
}

export interface LinearHostLabelPoll {
  /** One page of issues with the label (and team) for a scheduled label trigger; the key stays here. */
  pollLabel(trigger: { label: string; teamKey: string }): Promise<{ issues: AutomationLinearIssueSummary[] | null; error?: string }>;
}

export function createLinearService(deps: LinearServiceDeps): ILinearService & LinearHostLabelPoll {
  const now = deps.now ?? (() => Date.now());
  const linksFile = join(deps.directory, "task-links.json");
  const issued = new Map<string, { draft: LinearStatusDraft; key: string }>();

  async function loadKey(account?: string): Promise<string | null> {
    return deps.credentials.load(linearAccountCredentialKey(account));
  }

  async function client(account?: string): Promise<LinearClient> {
    if (await deps.isOffline?.()) throw new Error(OFFLINE);
    const apiKey = await loadKey(account);
    if (!apiKey) throw new Error(NO_KEY);
    return createLinearClient({
      apiKey,
      endpoint: resolveLinearEndpoint(deps.env),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
  }

  async function readLinks(): Promise<LinearTaskLink[]> {
    let raw: string;
    try {
      raw = await readFile(linksFile, "utf8");
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return [];
      throw error;
    }
    try {
      const parsed = JSON.parse(raw) as { links?: unknown };
      if (!Array.isArray(parsed.links)) return [];
      return parsed.links.flatMap((item) => {
        const link = storedLinkSchema.safeParse(item);
        return link.success ? [link.data as LinearTaskLink] : [];
      });
    } catch {
      logger.warn(undefined, "task links file is unreadable; starting from an empty list");
      return [];
    }
  }

  async function updateLinks<T>(mutate: (links: LinearTaskLink[]) => { links: LinearTaskLink[]; result: T }): Promise<T> {
    return withFileLock(linksFile, async () => {
      const { links, result } = mutate(await readLinks());
      await atomicWritePrivateTextFile(linksFile, `${JSON.stringify({ version: 1, links: links.slice(-LINK_LIMIT) }, null, 2)}\n`);
      return result;
    });
  }

  async function findLink(target: LinearTaskTarget): Promise<LinearTaskLink | null> {
    const key = linearTaskLinkKey(linearTaskTargetSchema.parse(target));
    return (await readLinks()).find((link) => linearTaskLinkKey(link) === key) ?? null;
  }

  function issue(draft: LinearStatusDraft, key: string): LinearStatusDraft {
    issued.delete(draft.digest);
    issued.set(draft.digest, { draft, key });
    while (issued.size > ISSUED_DRAFT_LIMIT) issued.delete(issued.keys().next().value as string);
    return draft;
  }

  /** A draft counts only when this Host issued it for this link and its text and digest still match. */
  function takeIssued(target: LinearTaskTarget, digest: string, draft?: LinearStatusDraft): LinearStatusDraft {
    const entry = issued.get(digest);
    const key = linearTaskLinkKey(target);
    if (
      !entry ||
      entry.key !== key ||
      (draft && (draft.body !== entry.draft.body || draft.issueId !== entry.draft.issueId || draft.digest !== entry.draft.digest)) ||
      linearStatusDraftDigest(entry.draft.issueId, entry.draft.body) !== digest
    ) {
      throw new Error("Confirm this comment before it is posted to Linear.");
    }
    return entry.draft;
  }

  async function markComment(target: LinearTaskTarget, comment: { id: string; url?: string }): Promise<LinearTaskLink> {
    const key = linearTaskLinkKey(target);
    return updateLinks((links) => {
      const index = links.findIndex((link) => linearTaskLinkKey(link) === key);
      if (index < 0) throw new Error("This task has no Linear issue.");
      const next: LinearTaskLink = {
        ...links[index]!,
        comment: { id: comment.id.slice(0, 200), ...(comment.url ? { url: comment.url.slice(0, 2048) } : {}), postedAt: now() },
      };
      links[index] = next;
      return { links, result: next };
    });
  }

  return {
    async getKeyStatus(account) {
      return { saved: Boolean(await loadKey(account)) };
    },
    async saveKey(input) {
      const apiKey = typeof input?.apiKey === "string" ? input.apiKey.trim() : "";
      if (apiKey.length > 200 || !LINEAR_API_KEY_PATTERN.test(apiKey)) {
        throw new Error("Enter a Linear personal API key (it starts with lin_api_).");
      }
      await deps.credentials.save(linearAccountCredentialKey(input.account), apiKey);
      logger.info(undefined, "Linear API key saved");
      return { saved: true };
    },
    async checkKey(account) {
      try {
        const viewer = await (await client(account)).viewer();
        return { name: viewer.name.slice(0, 200) };
      } catch (error) {
        throw plainError(error);
      }
    },
    async removeKey(account) {
      await deps.credentials.delete(linearAccountCredentialKey(account));
      logger.info(undefined, "Linear API key removed");
      return { saved: false };
    },
    async listIssues(params) {
      const input = z
        .object({
          label: z.string().trim().max(200).optional(),
          teamKey: z.string().trim().regex(/^[A-Za-z0-9]{0,10}$/u).optional(),
          after: z.string().max(1024).optional(),
        })
        .strict()
        .parse(params ?? {});
      try {
        return await (await client()).listIssues({
          ...(input.label ? { label: input.label } : {}),
          ...(input.teamKey ? { teamKey: input.teamKey.toUpperCase() } : {}),
          ...(input.after ? { after: input.after } : {}),
          first: 50,
        });
      } catch (error) {
        throw plainError(error);
      }
    },
    async previewIssue(params) {
      const { identifier } = z.object({ identifier: z.string().regex(LINEAR_IDENTIFIER_PATTERN) }).strict().parse(params);
      try {
        return await (await client()).previewIssue(identifier);
      } catch (error) {
        throw plainError(error);
      }
    },
    async prepareTask(params) {
      const input = z
        .object({
          identifier: z.string().regex(LINEAR_IDENTIFIER_PATTERN),
          digest: z.string().regex(/^[0-9a-f]{64}$/u),
          instruction: z.string().max(LINEAR_INSTRUCTION_MAX_CHARS),
        })
        .strict()
        .parse(params);
      try {
        return await verifyLinearIssueForTask(await client(), input, input.instruction);
      } catch (error) {
        throw plainError(error);
      }
    },
    async recordTaskLink(input) {
      const parsed = linearTaskLinkInputSchema.parse(input);
      const link: LinearTaskLink = {
        workspacePath: parsed.workspacePath,
        ...(parsed.workspaceIdentity ? { workspaceIdentity: parsed.workspaceIdentity } : {}),
        issueId: parsed.issueId,
        identifier: parsed.identifier,
        url: parsed.url,
        ...(parsed.branch ? { branch: parsed.branch } : {}),
        source: parsed.source,
        createdAt: now(),
      };
      const key = linearTaskLinkKey(link);
      return updateLinks((links) => ({ links: [...links.filter((item) => linearTaskLinkKey(item) !== key), link], result: link }));
    },
    getTaskLink: (target) => findLink(target),
    async draftStatusComment(params) {
      const input = linearTaskTargetSchema
        .extend({
          outcome: z.enum(["completed", "failed", "stopped"]),
          summary: z.string().max(8_000),
          body: z.string().max(16 * 1024).optional(),
        })
        .strict()
        .parse(params);
      const target = { workspacePath: input.workspacePath, ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}) };
      const link = await findLink(target);
      if (!link) throw new Error("This task has no Linear issue.");
      const draft = draftLinearStatusComment({
        issue: { id: link.issueId, identifier: link.identifier },
        outcome: input.outcome,
        summary: input.summary,
        ...(link.branch ? { branch: link.branch } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
      });
      return issue(draft, linearTaskLinkKey(link));
    },
    async postStatusComment(params) {
      const input = linearTaskTargetSchema
        .extend({ draft: linearStatusDraftSchema, confirmedDigest: z.string().max(64) })
        .strict()
        .parse(params);
      const target = { workspacePath: input.workspacePath, ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}) };
      const link = await findLink(target);
      if (!link) throw new Error("This task has no Linear issue.");
      if (link.source.kind !== "api") throw new Error("This task's issue came from an MCP server; post through that server.");
      const draft = takeIssued(target, input.draft.digest, input.draft);
      let posted: { id: string; url?: string };
      try {
        posted = await postConfirmedLinearComment(await client(), draft, { confirmedDigest: input.confirmedDigest });
      } catch (error) {
        throw plainError(error);
      }
      issued.delete(draft.digest);
      logger.info(undefined, "Linear status comment posted");
      return markComment(target, posted);
    },
    async recordPostedComment(params) {
      const input = linearTaskTargetSchema
        .extend({
          draftDigest: z.string().regex(/^[0-9a-f]{64}$/u),
          comment: z.object({ id: z.string().min(1).max(200), url: z.string().max(2048).optional() }).strict(),
        })
        .strict()
        .parse(params);
      const target = { workspacePath: input.workspacePath, ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}) };
      const link = await findLink(target);
      if (!link || link.source.kind !== "mcp") throw new Error("This task's issue did not come from an MCP server.");
      takeIssued(target, input.draftDigest);
      issued.delete(input.draftDigest);
      return markComment(target, input.comment);
    },
    async dismissStatusComment(target) {
      const key = linearTaskLinkKey(linearTaskTargetSchema.parse(target));
      return updateLinks((links) => {
        const index = links.findIndex((link) => linearTaskLinkKey(link) === key);
        if (index < 0) return { links, result: null };
        const next = { ...links[index]!, dismissedAt: now() };
        links[index] = next;
        return { links, result: next };
      });
    },
    async pollLabel(trigger) {
      if (await deps.isOffline?.()) return { issues: null, error: OFFLINE };
      const apiKey = await loadKey().catch(() => null);
      if (!apiKey) return { issues: null, error: "Linear triggers need a Linear API key in Settings → Connectors → Linear." };
      try {
        const page = await createLinearClient({
          apiKey,
          endpoint: resolveLinearEndpoint(deps.env),
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
        }).listIssues({ label: trigger.label, ...(trigger.teamKey ? { teamKey: trigger.teamKey } : {}), first: 50 });
        return {
          issues: page.issues.map((item) => ({ id: item.id, identifier: item.identifier, title: item.title, url: item.url, createdAt: item.createdAt })),
        };
      } catch (error) {
        return { issues: null, error: plainError(error).message.slice(0, 300) };
      }
    },
  };
}
