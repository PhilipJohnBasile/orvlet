// Session origin reaches sessions-index and the protocol snapshot (specs/composer-resume-session.md).
// Run with: cd apps/orvlet-cli/packages/bootstrap && pnpm exec tsx --test test/session-origin-index.row1831.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionId, SessionInfo } from "@orvlet/contracts";
import { mapSessionInfo } from "../src/orvlet-protocol/session-mapper.js";
import { createStoredSessionSummariesReader } from "../src/orvlet-protocol/v4-bridge-stored-summaries.js";
import type { OrvletProtocolAgentServerContext } from "../src/orvlet-protocol/server-types.js";

function session(origin?: "app" | "cli"): SessionInfo {
  return {
    id: "sess_cli" as SessionId,
    projectID: "project" as SessionInfo["projectID"],
    taskType: "interactive",
    slug: "sess_cli",
    directory: "/work/app",
    title: "Fix login redirect",
    version: "test",
    ...(origin ? { origin } : {}),
    time: { created: 1_000, updated: 2_000 },
  };
}

test("a stored CLI session keeps its origin in the sessions-index summary", async () => {
  const temp = await mkdtemp(join(tmpdir(), "orvlet-origin-index-"));
  try {
    const context = {
      deps: {
        env: { HOME: temp, ORVLET_DATA_BASE_DIR: temp } as NodeJS.ProcessEnv,
        sessionStore: {
          listSessions: async () => [session("cli"), { ...session("app"), id: "sess_app" as SessionId }],
          messages: async () => [],
        },
      },
    } as unknown as OrvletProtocolAgentServerContext;
    const summaries = await createStoredSessionSummariesReader(context)("/work/app");
    assert.deepEqual(
      summaries.map((summary) => [summary.sessionId, summary.origin]),
      [["sess_cli", "cli"], ["sess_app", "app"]],
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("a protocol snapshot maps the session origin; an older session without one is app", () => {
  const workspace = { workspacePath: "/work/app", workspaceKey: "/work/app" };
  const cli = mapSessionInfo({ session: session("cli"), workspace });
  const old = mapSessionInfo({ session: session(), workspace });
  assert.equal(cli.origin, "cli");
  assert.equal(old.origin, "app");
});
