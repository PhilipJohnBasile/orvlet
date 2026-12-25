// Review comment store (specs/review-feedback.md, "Ownership and persistence"): one JSON file per
// task under `<orvlet data root>/review-comments/v1/`, written atomically with mode 0600, serialized
// per task and under the file's lock across window Hosts. An unreadable file is set aside and never
// overwritten silently; an encrypted file without its key is reported locked and left as it is
// (specs/encrypted-storage.md, "Artifact and review encryption").
import { randomUUID } from "node:crypto";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock } from "@orvlet/shared/node";
import {
  REVIEW_COMMENTS_MAX_PER_TASK,
  buildCellTarget,
  elementTargetMatchesKind,
  resolveElementAnchor,
  reviewCommentAgentReplySchema,
  reviewCommentAnchorSchema,
  reviewCommentBodySchema,
  reviewCommentFileSchema,
  type ElementCommentResolution,
  type ElementSnapshot,
  type ReviewComment,
  type ReviewCommentAgentReply,
  type ReviewCommentAnchor,
  type ReviewCommentFile,
} from "@orvlet/shared";
import { resolveArtifactTaskKey } from "../artifacts/artifactStore.js";
import { writeJsonAtomically } from "../artifacts/artifactIndex.js";
import { plaintextArtifactCipher, type ArtifactStorageCipher } from "../encryptedStorage/artifactEnvelope.js";
import type { IReviewCommentService } from "./reviewComments.js";
import { ElementSnapshotError, readElementSnapshot } from "./elementSnapshot.js";

function withoutAgentReply(comment: ReviewComment): ReviewComment {
  const { agentReply: _dropped, ...rest } = comment;
  return rest;
}

const NOT_FOUND = "The comment no longer exists.";

type ElementAnchor = Extract<ReviewCommentAnchor, { kind: "element" }>;
type SnapshotRead = { snapshot: ElementSnapshot } | { snapshot: null; detail?: string };

/** Reads each file once; a missing file reads as `null`, a refused one carries its reason. */
function snapshotReader(workspacePath: string, read = readElementSnapshot) {
  const cache = new Map<string, Promise<SnapshotRead>>();
  return (path: string) => {
    let pending = cache.get(path);
    if (!pending) {
      pending = read(workspacePath, path).then(
        (snapshot): SnapshotRead => ({ snapshot }),
        (error: unknown): SnapshotRead =>
          error instanceof ElementSnapshotError && error.message !== "The file cannot be found."
            ? { snapshot: null, detail: error.message }
            : { snapshot: null },
      );
      cache.set(path, pending);
    }
    return pending;
  };
}

async function resolveOne(
  id: string,
  anchor: ElementAnchor,
  read: ReturnType<typeof snapshotReader>,
): Promise<ElementCommentResolution> {
  const result = await read(anchor.path);
  const resolution = resolveElementAnchor(anchor, result.snapshot);
  const detail = !result.snapshot && "detail" in result && result.detail ? result.detail : resolution.detail;
  return {
    id,
    state: resolution.state,
    detail,
    ...(resolution.location ? { location: resolution.location } : {}),
    ...(result.snapshot ? { currentSha256: result.snapshot.sha256 } : {}),
  };
}

export function createReviewCommentStore(options: {
  /** Resolved per call: the data base directory can change after startup. */
  rootDir: string | (() => string);
  now?: () => number;
  onWarning?: (message: string) => void;
  /** Encryption at rest handed over by the encrypted-storage service; plaintext without it. */
  cipher?: ArtifactStorageCipher;
}): IReviewCommentService {
  const now = options.now ?? Date.now;
  const warn = options.onWarning ?? (() => {});
  const cipher = options.cipher ?? plaintextArtifactCipher("reviewComments");
  const locks = new Map<string, Promise<unknown>>();
  const rootDir = () => (typeof options.rootDir === "function" ? options.rootDir() : options.rootDir);
  const filePath = (taskKey: string) => join(rootDir(), `${taskKey}.json`);

  async function read(path: string, relativePath: string): Promise<ReviewCommentFile> {
    let stored: Buffer;
    try {
      stored = await readFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, comments: [] };
      throw error;
    }
    // A file that cannot be opened (missing or wrong key) throws here: never set aside or replaced.
    const text = (await cipher.decode(relativePath, stored)).toString("utf8");
    try {
      return reviewCommentFileSchema.parse(JSON.parse(text));
    } catch (error) {
      const aside = `${path}.corrupt-${now()}`;
      await rename(path, aside);
      warn(`Review comments were unreadable and were moved to ${aside}: ${error instanceof Error ? error.message : String(error)}`);
      return { version: 1, comments: [] };
    }
  }

  /**
   * Runs one read-modify-write per task at a time. A change holds the file's lock, so a window Host
   * sharing the data folder or an encryption conversion never interleaves with it, and the cipher
   * reads the encryption posture inside that lock.
   */
  function withTask<T>(
    taskId: string,
    run: (file: ReviewCommentFile, save: (next: ReviewCommentFile) => Promise<void>) => Promise<T>,
    access: "read" | "write" = "write",
  ) {
    const taskKey = resolveArtifactTaskKey(taskId);
    const path = filePath(taskKey);
    const relativePath = `${taskKey}.json`;
    const step = async () =>
      run(await read(path, relativePath), (file) =>
        writeJsonAtomically(path, reviewCommentFileSchema.parse(file), (plaintext) => cipher.encode(relativePath, plaintext)),
      );
    const previous = locks.get(taskKey) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => (access === "write" ? withFileLock(path, step) : step()));
    locks.set(taskKey, next);
    void next.finally(() => {
      if (locks.get(taskKey) === next) locks.delete(taskKey);
    }).catch(() => undefined);
    return next;
  }

  function find(file: ReviewCommentFile, id: string): ReviewComment {
    const comment = file.comments.find((entry) => entry.id === id);
    if (!comment) throw new Error(NOT_FOUND);
    return comment;
  }

  return {
    list: ({ taskId }) => withTask(taskId, async (file) => file.comments, "read"),

    add: ({ taskId, anchor, body }) =>
      withTask(taskId, async (file, save) => {
        if (file.comments.length >= REVIEW_COMMENTS_MAX_PER_TASK) {
          throw new Error(`This task has ${REVIEW_COMMENTS_MAX_PER_TASK} comments. Delete resolved ones first.`);
        }
        const time = now();
        const parsedAnchor = reviewCommentAnchorSchema.parse(anchor);
        if (parsedAnchor.kind === "element" && !elementTargetMatchesKind(parsedAnchor.documentKind, parsedAnchor.target)) {
          throw new Error("The element does not match the kind of file.");
        }
        const comment: ReviewComment = {
          id: randomUUID(),
          anchor: parsedAnchor,
          body: reviewCommentBodySchema.parse(body),
          status: "open",
          createdAt: time,
          updatedAt: time,
        };
        await save({ version: 1, comments: [...file.comments, comment] });
        return comment;
      }),

    update: ({ taskId, id, body, status }) =>
      withTask(taskId, async (file, save) => {
        const current = find(file, id);
        const next: ReviewComment = {
          ...current,
          ...(body !== undefined ? { body: reviewCommentBodySchema.parse(body) } : {}),
          ...(status === "open" || status === "resolved" ? { status } : {}),
          updatedAt: now(),
        };
        await save({ version: 1, comments: file.comments.map((entry) => (entry.id === id ? next : entry)) });
        return next;
      }),

    remove: ({ taskId, id }) =>
      withTask(taskId, async (file, save) => {
        find(file, id);
        await save({ version: 1, comments: file.comments.filter((entry) => entry.id !== id) });
      }),

    markSent: ({ taskId, ids, deliveredTo }) =>
      withTask(taskId, async (file, save) => {
        const wanted = new Set(ids);
        const time = now();
        const comments = file.comments.map((entry) =>
          wanted.has(entry.id) ? withoutAgentReply({ ...entry, sentAt: time, updatedAt: time, ...(deliveredTo ? { deliveredTo } : {}) }) : entry,
        );
        await save({ version: 1, comments });
        return comments.filter((entry) => wanted.has(entry.id));
      }),

    resolveDelivered: ({ taskId, requesterSessionId, ids }) =>
      withTask(taskId, async (file, save) => {
        const time = now();
        const resolved: string[] = [];
        const refused: Array<{ id: string; reason: string }> = [];
        const changed = new Set<string>();
        for (const id of new Set(ids)) {
          const entry = file.comments.find((comment) => comment.id === id);
          if (!entry) refused.push({ id, reason: NOT_FOUND });
          else if (entry.deliveredTo !== requesterSessionId) refused.push({ id, reason: "This comment was not delivered to this chat." });
          else {
            resolved.push(id);
            if (entry.status !== "resolved") changed.add(id);
          }
        }
        if (changed.size > 0) {
          await save({
            version: 1,
            comments: file.comments.map((entry) => (changed.has(entry.id) ? { ...entry, status: "resolved" as const, updatedAt: time } : entry)),
          });
        }
        return { resolved, refused };
      }),

    replyDelivered: ({ taskId, requesterSessionId, replies }) =>
      withTask(taskId, async (file, save) => {
        const time = now();
        const replied: string[] = [];
        const refused: Array<{ id: string; reason: string }> = [];
        const next = new Map<string, ReviewCommentAgentReply>();
        for (const reply of replies) {
          const entry = file.comments.find((comment) => comment.id === reply.id);
          if (!entry) refused.push({ id: reply.id, reason: NOT_FOUND });
          else if (entry.deliveredTo !== requesterSessionId) refused.push({ id: reply.id, reason: "This comment was not delivered to this chat." });
          else {
            const parsed = reviewCommentAgentReplySchema.safeParse({ text: reply.text, askedQuestion: reply.askedQuestion, at: time });
            if (!parsed.success) refused.push({ id: reply.id, reason: "The reply text is empty or too long." });
            else {
              next.set(reply.id, parsed.data);
              replied.push(reply.id);
            }
          }
        }
        if (next.size > 0) {
          await save({
            version: 1,
            comments: file.comments.map((entry) => {
              const agentReply = next.get(entry.id);
              return agentReply ? { ...entry, agentReply, updatedAt: time } : entry;
            }),
          });
        }
        return { replied, refused };
      }),

    elementSnapshot: ({ workspacePath, path }) => readElementSnapshot(workspacePath, path),

    resolveElements: ({ taskId, workspacePath }) =>
      withTask(
        taskId,
        async (file) => {
          const read = snapshotReader(workspacePath);
          const elements = file.comments.filter(
            (comment): comment is ReviewComment & { anchor: ElementAnchor } => comment.anchor.kind === "element",
          );
          return Promise.all(elements.map((comment) => resolveOne(comment.id, comment.anchor, read)));
        },
        "read",
      ),

    reanchor: ({ taskId, workspacePath, id }) =>
      withTask(taskId, async (file, save) => {
        const current = find(file, id);
        if (current.anchor.kind !== "element") throw new Error("Only element comments can be re-anchored.");
        const anchor = current.anchor;
        const read = snapshotReader(workspacePath);
        const resolution = await resolveOne(id, anchor, read);
        if (resolution.state === "deleted") throw new Error("The element was deleted; resolve or delete the comment.");
        if (!resolution.location || !resolution.currentSha256) {
          throw new Error("The element cannot be located without guessing. Choose it again and add a new comment.");
        }
        let target = resolution.location;
        const located = resolution.location;
        if (located.type === "cell") {
          // Rebuild the cell's keys and fingerprints from the current sheet: the offered location
          // still carries the old ones, so a position-anchored cell would stay stale forever.
          const { snapshot } = await read(anchor.path);
          const sheet = snapshot?.sheets?.find((entry) => entry.name === located.sheet);
          if (!sheet || snapshot?.sha256 !== resolution.currentSha256) {
            throw new Error("The element cannot be located without guessing. Choose it again and add a new comment.");
          }
          target = buildCellTarget(sheet, located.cell);
        }
        const next: ReviewComment = {
          ...current,
          anchor: reviewCommentAnchorSchema.parse({ ...anchor, documentSha256: resolution.currentSha256, target }),
          updatedAt: now(),
        };
        await save({ version: 1, comments: file.comments.map((entry) => (entry.id === id ? next : entry)) });
        return next;
      }),
  };
}
