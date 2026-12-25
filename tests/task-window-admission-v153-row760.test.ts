import assert from "node:assert/strict";
import test from "node:test";
import {
  untrustedOpenTaskWindowRequestSchema,
  type UntrustedOpenTaskWindowRequest,
  type TaskWindowLookupResult,
} from "../packages/shared/src/index.ts";
import { admitLocalTaskWindowRequest } from "../packages/desktop/src/main/desktopTaskWindowLookup.ts";

const request: UntrustedOpenTaskWindowRequest = {
  taskId: "task-1",
  workspacePath: "/project",
  view: "design",
};
const available: TaskWindowLookupResult = {
  type: "task-window-lookup-result",
  requestId: "00000000-0000-4000-8000-000000000001",
  status: "available",
};

test("Main rejects a remote identity even when its path is in the owner's local snapshot", async () => {
  const remoteRequest = { ...request, workspaceIdentity: "remote:ssh:host:/project" };
  assert.equal(untrustedOpenTaskWindowRequestSchema.safeParse(remoteRequest).success, true);
  let lookups = 0;
  const admitted = await admitLocalTaskWindowRequest(remoteRequest, {
    workspacePaths: () => new Set([request.workspacePath]),
    lookupLocalTask: async () => {
      lookups += 1;
      return available;
    },
    ownerStillCurrent: () => true,
  });
  assert.equal(admitted, false);
  assert.equal(lookups, 0);
});

test("Main rejects a remote session and requires current local workspace membership", async () => {
  let lookups = 0;
  const remoteSession = await admitLocalTaskWindowRequest(
    { ...request, remoteSessionId: "session-1" },
    {
      workspacePaths: () => new Set([request.workspacePath]),
      lookupLocalTask: async () => {
        lookups += 1;
        return available;
      },
      ownerStillCurrent: () => true,
    },
  );
  const wrongOwnerPath = await admitLocalTaskWindowRequest(request, {
    workspacePaths: () => new Set(["/other"]),
    lookupLocalTask: async () => {
      lookups += 1;
      return available;
    },
    ownerStillCurrent: () => true,
  });
  assert.equal(remoteSession, false);
  assert.equal(wrongOwnerPath, false);
  assert.equal(lookups, 0);
});

test("Main rejects an available lookup result after the owner becomes stale", async () => {
  let ownerCurrent = true;
  let release!: (result: TaskWindowLookupResult) => void;
  const pending = admitLocalTaskWindowRequest(request, {
    workspacePaths: () => new Set([request.workspacePath]),
    lookupLocalTask: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
    ownerStillCurrent: () => ownerCurrent,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  ownerCurrent = false;
  release(available);
  assert.equal(await pending, false);
});

test("Main admits an exact local task only while its owner and path remain current", async () => {
  assert.equal(
    await admitLocalTaskWindowRequest(request, {
      workspacePaths: () => new Set([request.workspacePath]),
      lookupLocalTask: async () => available,
      ownerStillCurrent: () => true,
    }),
    true,
  );
  let lookups = 0;
  assert.equal(
    await admitLocalTaskWindowRequest(
      { ...request, workspaceIdentity: "/project" },
      {
        workspacePaths: () => new Set([request.workspacePath]),
        lookupLocalTask: async () => {
          lookups += 1;
          return available;
        },
        ownerStillCurrent: () => true,
      },
    ),
    true,
  );
  assert.equal(lookups, 1, "the path itself can be a local workspace identity");
});
