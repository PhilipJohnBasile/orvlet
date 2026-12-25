// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/spotlightContinuation.test.ts
// Renderer Spotlight continuation resolver & ID round-trips (specs/shortcuts-and-spotlight.md, MAC-07).
import assert from "node:assert/strict";
import test from "node:test";
import type { ArtifactSummary } from "@orvlet/services";
import type { FileEntry, KnowledgeCollectionView, KnowledgeListing, OrvletTaskMeta } from "@orvlet/shared";
import {
  SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY,
  SPOTLIGHT_ACTIVITY_TYPE,
  parseSpotlightContinuationTarget,
  spotlightContentItemId,
} from "@orvlet/shared/shortcuts-spotlight";
import {
  computeMeetingNoteSpotlightId,
  formatArtifactSpotlightItemId,
  parseArtifactSpotlightItemId,
} from "../src/spotlight/spotlightContentIds.js";
import {
  SPOTLIGHT_ITEM_AMBIGUOUS_MESSAGE,
  SPOTLIGHT_ITEM_REMOTE_REFUSED_MESSAGE,
  SPOTLIGHT_ITEM_UNAVAILABLE_MESSAGE,
  collectSpotlightTaskCandidates,
  resolveSpotlightContentTarget,
  type SpotlightContentTarget,
} from "../src/spotlight/spotlightContinuationResolver.js";
import {
  addPendingSpotlightKnowledgeCollectionListener,
  consumePendingSpotlightKnowledgeCollection,
  setPendingSpotlightKnowledgeCollection,
} from "../src/spotlight/spotlightKnowledgeFocus.js";

function parseContentActivity(identifier: string): SpotlightContentTarget {
  const parsed = parseSpotlightContinuationTarget(SPOTLIGHT_ACTIVITY_TYPE, {
    [SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY]: identifier,
  });
  assert.ok(parsed && parsed.kind !== "task", `expected non-task target for ${identifier}`);
  return parsed;
}

function makeCollection(id: string, name: string): KnowledgeCollectionView {
  return {
    id,
    name,
    description: "",
    scope: "global",
    workspaceKey: null,
    sources: [],
    state: "indexed",
    stats: { files: 1, chunks: 1, pdfPages: 0, ocrPages: 0, embeddedChunks: 0, skipped: 0 },
  };
}

function makeListing(collections: KnowledgeCollectionView[], extra: Partial<KnowledgeListing> = {}): KnowledgeListing {
  return {
    workspaceKey: null,
    collections,
    embedding: { configured: false, hasApiKey: false, localEndpoint: false, engineAvailable: false },
    ...extra,
  };
}

function makeArtifact(artifactId: string, path: string, title: string): ArtifactSummary {
  return {
    artifactId,
    taskKey: "task",
    path,
    kind: "html",
    title,
    starred: false,
    createdAt: 1,
    updatedAt: 2,
    latestVersionHash: "h1",
    versionCount: 1,
    hasThumbnail: false,
    approvedCdnUrls: [],
    cdnCandidates: [],
  };
}

function makeFileEntry(
  name: string,
  path: string,
  type: "file" | "directory",
  isSymbolicLink = false,
): FileEntry {
  return { name, path, type, isSymbolicLink };
}

test("knowledge collection: reporter id -> Spotlight prefix -> parser -> local owner resolver", async () => {
  const indexedId = spotlightContentItemId("knowledgeCollections", "kc_alpha1234");
  const target = parseContentActivity(indexedId);

  const resolved = await resolveSpotlightContentTarget(target, {
    workspaces: [{ workspacePath: "/w/app" }],
    tasks: [],
    knowledgeService: {
      listCollections: async ({ workspace }) => {
        assert.equal(workspace, null, "always queries Local Host global collections");
        return makeListing([makeCollection("kc_alpha1234", "Architecture Notes")]);
      },
    },
  });
  assert.deepEqual(resolved, {
    status: "resolved",
    target: {
      kind: "knowledgeCollection",
      collectionId: "kc_alpha1234",
      name: "Architecture Notes",
    },
  });

  // Pending knowledge focus bus delivers once and notifies listeners.
  let notified = 0;
  const dispose = addPendingSpotlightKnowledgeCollectionListener(() => {
    notified += 1;
  });
  setPendingSpotlightKnowledgeCollection("kc_alpha1234");
  assert.equal(notified, 1);
  assert.equal(consumePendingSpotlightKnowledgeCollection(), "kc_alpha1234");
  assert.equal(consumePendingSpotlightKnowledgeCollection(), undefined);
  dispose();

  // Deleted collection returns an honest unavailable message.
  const deleted = await resolveSpotlightContentTarget(target, {
    workspaces: [{ workspacePath: "/w/app" }],
    tasks: [],
    knowledgeService: { listCollections: async () => makeListing([]) },
  });
  assert.deepEqual(deleted, {
    status: "unavailable",
    reason: "not-found",
    message: SPOTLIGHT_ITEM_UNAVAILABLE_MESSAGE,
  });

  // Duplicate collection id is refused as ambiguous.
  const ambiguous = await resolveSpotlightContentTarget(target, {
    workspaces: [],
    tasks: [],
    knowledgeService: {
      listCollections: async () =>
        makeListing([makeCollection("kc_alpha1234", "One"), makeCollection("kc_alpha1234", "Two")]),
    },
  });
  assert.deepEqual(ambiguous, {
    status: "unavailable",
    reason: "ambiguous",
    message: SPOTLIGHT_ITEM_AMBIGUOUS_MESSAGE,
  });

  // Remote workspace listing is refused.
  const remote = await resolveSpotlightContentTarget(target, {
    workspaces: [],
    tasks: [],
    knowledgeService: {
      listCollections: async () =>
        makeListing([makeCollection("kc_alpha1234", "Remote")], { remoteWorkspace: true }),
    },
  });
  assert.deepEqual(remote, {
    status: "unavailable",
    reason: "remote-refused",
    message: SPOTLIGHT_ITEM_REMOTE_REFUSED_MESSAGE,
  });
});

test("meeting note: SHA-256 reporter id round-trips, ignores remote workspaces, and rejects deleted or symlinked notes", async () => {
  const noteName = "2026-12-03 Release Review.md";
  const digest = await computeMeetingNoteSpotlightId("/w/local-app", noteName);
  const indexedId = spotlightContentItemId("meetingNotes", digest);
  const target = parseContentActivity(indexedId);

  const scannedRoots: string[] = [];
  const fileService = {
    resolvePath: async ({ path }: { path: string }) => path,
    readdir: async ({ path }: { path: string }): Promise<FileEntry[]> => {
      scannedRoots.push(path);
      if (path === "/w/local-app") {
        return [makeFileEntry("meeting-notes", "/w/local-app/meeting-notes", "directory")];
      }
      if (path === "/w/local-app/meeting-notes") {
        return [
          makeFileEntry("notes.txt", "/w/local-app/meeting-notes/notes.txt", "file"),
          makeFileEntry(noteName, `/w/local-app/meeting-notes/${noteName}`, "file"),
        ];
      }
      return [];
    },
  };

  const resolved = await resolveSpotlightContentTarget(target, {
    workspaces: [
      {
        workspacePath: "/w/remote-app",
        workspaceIdentity: "remote:ssh:box:22:alice:/w/remote-app",
        remoteSessionId: "rs-1",
      },
      { workspacePath: "/w/conversation", workspacePurpose: "conversation" },
      { workspacePath: "/w/local-app" },
    ],
    tasks: [],
    fileService,
  });

  assert.deepEqual(resolved, {
    status: "resolved",
    target: {
      kind: "meetingNote",
      workspacePath: "/w/local-app",
      workspaceKey: "/w/local-app",
      filePath: `/w/local-app/meeting-notes/${noteName}`,
      fileName: noteName,
      title: "2026-12-03 Release Review",
    },
  });
  assert.deepEqual(
    scannedRoots,
    ["/w/local-app", "/w/local-app/meeting-notes"],
    "remote and conversation workspaces are never scanned",
  );

  // Deleted note returns an honest unavailable message.
  const deleted = await resolveSpotlightContentTarget(target, {
    workspaces: [{ workspacePath: "/w/local-app" }],
    tasks: [],
    fileService: {
      resolvePath: async ({ path }) => path,
      readdir: async ({ path }) =>
        path === "/w/local-app"
          ? [makeFileEntry("meeting-notes", "/w/local-app/meeting-notes", "directory")]
          : [],
    },
  });
  assert.deepEqual(deleted, {
    status: "unavailable",
    reason: "not-found",
    message: SPOTLIGHT_ITEM_UNAVAILABLE_MESSAGE,
  });

  // Symlinked meeting-notes directory or escaping symlink file is refused.
  const symlinked = await resolveSpotlightContentTarget(target, {
    workspaces: [{ workspacePath: "/w/local-app" }],
    tasks: [],
    fileService: {
      resolvePath: async ({ path }) =>
        path.endsWith(noteName) ? `/etc/${noteName}` : path,
      readdir: async ({ path }) => {
        if (path === "/w/local-app") {
          return [makeFileEntry("meeting-notes", "/w/local-app/meeting-notes", "directory")];
        }
        return [makeFileEntry(noteName, `/w/local-app/meeting-notes/${noteName}`, "file")];
      },
    },
  });
  assert.deepEqual(symlinked, {
    status: "unavailable",
    reason: "not-found",
    message: SPOTLIGHT_ITEM_UNAVAILABLE_MESSAGE,
  });
});

test("artifact: taskId:artifactId (including colons in taskId) round-trips and enforces unique local ownership", async () => {
  const taskId = "sess_1:a-b.c";
  const artifactId = "0123456789abcdef01234567";
  const itemId = formatArtifactSpotlightItemId(taskId, artifactId);
  assert.equal(itemId, `${taskId}:${artifactId}`);
  assert.deepEqual(parseArtifactSpotlightItemId(itemId!), { taskId, artifactId });

  const indexedId = spotlightContentItemId("artifacts", itemId!);
  const target = parseContentActivity(indexedId);

  const resolved = await resolveSpotlightContentTarget(target, {
    workspaces: [
      { workspacePath: "/w/local-app" },
      { workspacePath: "/w/other-local" },
    ],
    tasks: [{ taskId, workspacePath: "/w/local-app" }],
    artifactService: {
      listArtifacts: async ({ taskId: requested }) => {
        assert.equal(requested, taskId);
        return [makeArtifact(artifactId, "/w/local-app/chart.html", "Quarterly Chart")];
      },
    },
  });
  assert.deepEqual(resolved, {
    status: "resolved",
    target: {
      kind: "artifact",
      taskId,
      artifactId,
      workspacePath: "/w/local-app",
      workspaceKey: "/w/local-app",
      artifactPath: "/w/local-app/chart.html",
      title: "Quarterly Chart",
    },
  });

  // Fallback to Local Host getTaskMeta when task is not yet in memory caches.
  const resolvedViaTaskService = await resolveSpotlightContentTarget(target, {
    workspaces: [{ workspacePath: "/w/local-app" }],
    tasks: [],
    taskService: {
      getTaskMeta: async ({ taskId: id, workspacePath }) =>
        ({ taskId: id, workspacePath } as OrvletTaskMeta),
    },
    artifactService: {
      listArtifacts: async () => [makeArtifact(artifactId, "/w/local-app/chart.html", "Quarterly Chart")],
    },
  });
  assert.equal(resolvedViaTaskService.status, "resolved");

  // Deleted artifact is refused honestly.
  const deletedArtifact = await resolveSpotlightContentTarget(target, {
    workspaces: [{ workspacePath: "/w/local-app" }],
    tasks: [{ taskId, workspacePath: "/w/local-app" }],
    artifactService: { listArtifacts: async () => [] },
  });
  assert.deepEqual(deletedArtifact, {
    status: "unavailable",
    reason: "not-found",
    message: SPOTLIGHT_ITEM_UNAVAILABLE_MESSAGE,
  });

  // Ambiguous local task matching two open local workspaces is refused rather than guessing.
  const ambiguousTask = await resolveSpotlightContentTarget(target, {
    workspaces: [{ workspacePath: "/w/one" }, { workspacePath: "/w/two" }],
    tasks: [
      { taskId, workspacePath: "/w/one" },
      { taskId, workspacePath: "/w/two" },
    ],
    artifactService: {
      listArtifacts: async () => [makeArtifact(artifactId, "/w/one/chart.html", "Chart")],
    },
  });
  assert.deepEqual(ambiguousTask, {
    status: "unavailable",
    reason: "ambiguous",
    message: SPOTLIGHT_ITEM_AMBIGUOUS_MESSAGE,
  });

  // Remote-only task sharing the same filesystem path as a local workspace is refused.
  const remoteOnly = await resolveSpotlightContentTarget(target, {
    workspaces: [
      { workspacePath: "/w/app" },
      {
        workspacePath: "/w/app",
        workspaceIdentity: "remote:ssh:box:22:alice:/w/app",
        remoteSessionId: "rs-9",
      },
    ],
    tasks: [
      {
        taskId,
        workspacePath: "/w/app",
        workspaceIdentity: "remote:ssh:box:22:alice:/w/app",
        remoteSessionId: "rs-9",
      },
    ],
    artifactService: {
      listArtifacts: async () => {
        throw new Error("must not query local artifacts for remote-only tasks");
      },
    },
  });
  assert.deepEqual(remoteOnly, {
    status: "unavailable",
    reason: "remote-refused",
    message: SPOTLIGHT_ITEM_REMOTE_REFUSED_MESSAGE,
  });

  // Closed local workspace refuses opening.
  const closedWorkspace = await resolveSpotlightContentTarget(target, {
    workspaces: [{ workspacePath: "/w/other" }],
    tasks: [{ taskId, workspacePath: "/w/closed" }],
    artifactService: {
      listArtifacts: async () => [makeArtifact(artifactId, "/w/closed/chart.html", "Chart")],
    },
  });
  assert.deepEqual(closedWorkspace, {
    status: "unavailable",
    reason: "not-found",
    message: SPOTLIGHT_ITEM_UNAVAILABLE_MESSAGE,
  });

  // Malformed artifact id (missing separator or traversal) returns invalid.
  assert.deepEqual(
    await resolveSpotlightContentTarget(
      { kind: "artifact", id: "missing-separator" },
      { workspaces: [], tasks: [], artifactService: { listArtifacts: async () => [] } },
    ),
    {
      status: "unavailable",
      reason: "invalid",
      message: SPOTLIGHT_ITEM_UNAVAILABLE_MESSAGE,
    },
  );
  assert.deepEqual(
    await resolveSpotlightContentTarget(
      { kind: "artifact", id: "..:art1" },
      { workspaces: [], tasks: [], artifactService: { listArtifacts: async () => [] } },
    ),
    {
      status: "unavailable",
      reason: "invalid",
      message: SPOTLIGHT_ITEM_UNAVAILABLE_MESSAGE,
    },
  );
});

test("collectSpotlightTaskCandidates preserves remote identities across all window sources", () => {
  const candidates = collectSpotlightTaskCandidates({
    indexes: [
      {
        workspacePath: "/srv/app",
        workspaceIdentity: "remote:ssh:box:22:alice:/srv/app",
        endpointKey: "rs-1",
        sessions: [{ sessionId: "remote-t1" }],
      },
      {
        workspacePath: "/w/local",
        sessions: [{ sessionId: "local-t1" }],
      },
    ],
    cachedTasks: [{ taskId: "cached-t1", workspacePath: "/w/local" }],
    sessionWorkspaces: {
      "remote:ssh:box:22:alice:/srv/app": { activeTaskId: "remote-active" },
      "/w/local": { activeTaskId: "local-active" },
    },
  });
  assert.deepEqual(candidates, [
    {
      taskId: "remote-t1",
      workspacePath: "/srv/app",
      workspaceIdentity: "remote:ssh:box:22:alice:/srv/app",
      remoteSessionId: "rs-1",
    },
    { taskId: "local-t1", workspacePath: "/w/local" },
    { taskId: "cached-t1", workspacePath: "/w/local" },
    {
      taskId: "remote-active",
      workspacePath: "remote:ssh:box:22:alice:/srv/app",
      workspaceIdentity: "remote:ssh:box:22:alice:/srv/app",
    },
    { taskId: "local-active", workspacePath: "/w/local" },
  ]);
});
