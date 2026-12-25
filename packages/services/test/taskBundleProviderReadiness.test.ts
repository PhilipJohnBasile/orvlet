import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createSessionTraceId } from "@orvlet/shared";
import { setDataBaseDir } from "../src/paths.js";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";

test("only explicit taskBundle history reaches the storage owner without provider readiness", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-import-readiness-"));
  setDataBaseDir(directory);
  let starts = 0;
  const service = createOrvletAgentService({
    commandResolver: async () => {
      starts++;
      throw new Error("STORAGE_OWNER_REQUESTED");
    },
  });
  const base = {
    workspacePath: directory,
    sessionId: "inert-fixture",
    sessionTraceId: createSessionTraceId(),
    persistence: "immediate" as const,
  };
  try {
    await assert.rejects(
      service.createSession(base),
      (error: unknown) => (error as { code?: string }).code === "ORVLET_AGENT_PROVIDER_NOT_READY",
    );
    assert.equal(starts, 0, "normal creation must not start an unready model runtime");
    await assert.rejects(
      service.createSession({
        ...base,
        importedHistory: {
          source: "taskBundle",
          title: "Imported fixture",
          createdAt: 1,
          updatedAt: 2,
          messages: [{ role: "user", content: "Historical text", timestamp: 1 }],
        },
      }),
      /STORAGE_OWNER_REQUESTED/u,
    );
    assert.equal(
      starts,
      1,
      "taskBundle admission reaches the existing storage client without model readiness",
    );
  } finally {
    await service.disposeAllAndWait();
    setDataBaseDir(null);
    await rm(directory, { recursive: true, force: true });
  }
});
