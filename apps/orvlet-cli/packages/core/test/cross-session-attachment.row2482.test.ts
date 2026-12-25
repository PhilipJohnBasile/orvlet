// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/cross-session-attachment.row2482.test.ts
// specs/internal-references.md "attachment://": another task's attachment is read only with the user's permission, each time.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { COMPACT_PROFILE_TOOL_NAMES } from "../src/tool/prompt-profile-tools.ts";

const textPart = (name: string, text: string) => ({
  id: `p_${name}`, sessionID: "other", messageID: "m1", type: "file", mime: "text/plain", filename: name,
  url: `data:text/plain;base64,${Buffer.from(text).toString("base64")}`,
});
const imagePart = { id: "p_img", sessionID: "other", messageID: "m1", type: "file", mime: "image/png", filename: "shot.png", url: "data:image/png;base64,AAAA" };

async function setup(decision: "allow" | "deny") {
  const root = await mkdtemp(join(tmpdir(), "row2482-"));
  const workspace = join(root, "project");
  await mkdir(workspace, { recursive: true });
  const asked: { toolName: string; reason: string; input: unknown }[] = [];
  const messages = (id: string) => [{ info: { id: "m1", sessionID: id, role: "user" }, parts: id === "other" ? [textPart("notes.txt", "Secret plan: ship on Friday."), imagePart] : [textPart("mine.txt", "my own file")] }];
  const registry = createToolRegistry();
  registry.register(readToolEntry);
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: { requestPermission: async (request: never) => { asked.push({ toolName: (request as { toolName: string }).toolName, reason: (request as { reason: string }).reason, input: (request as { input: unknown }).input }); return { decision }; } },
    emitEvent: async () => {},
    sessionId: "current",
    sessionStore: {
      getSession: async (id: string) => (id === "other" || id === "current" ? { id, directory: workspace, projectID: "p" } : id === "foreign" ? { id, directory: "/somewhere/else", projectID: "q" } : undefined),
      messages: async ({ sessionID }: { sessionID: string }) => messages(sessionID),
      getProjectPermission: async () => null,
      saveProjectPermission: async () => null,
    } as never,
    fileSystemPort: new NodeFileSystemAdapter(),
    workingDirectory: workspace,
    workspaceRoot: workspace,
    mode: "build",
  } as never);
  let n = 0;
  const read = async (path: string) => executor.execute({ id: `c${++n}`, name: "Read", input: { file_path: path } });
  return { asked, read, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("another task's attachment is asked for each time and returned when allowed; the access is named in the ask", async () => {
  const t = await setup("allow");
  try {
    const first = await t.read("attachment://other/notes.txt");
    assert.equal(t.asked.length, 1, "asked once for the first read");
    assert.match(t.asked[0]!.reason, /“notes\.txt”.*another task.*each read asks again/u);
    assert.match(JSON.stringify(first.output), /Secret plan: ship on Friday\./u);
    assert.match(JSON.stringify(first.output), /read with the user's permission/u);
    await t.read("attachment://other/notes.txt");
    assert.equal(t.asked.length, 2, "a second read asks again");
    const list = await t.read("attachment://other");
    assert.equal(t.asked.length, 3, "the list asks too");
    assert.match(JSON.stringify(list.output), /notes\.txt \(text\/plain\)/u);
    assert.match(JSON.stringify(list.output), /shot\.png \(image\/png\)/u);
    const image = await t.read("attachment://other/shot.png");
    assert.match(JSON.stringify(image.output), /not text/u);
  } finally {
    await t.cleanup();
  }
});

test("a denied ask returns nothing; the task's own attachments and another project's task never ask or read", async () => {
  const denied = await setup("deny");
  try {
    const refused = await denied.read("attachment://other/notes.txt");
    assert.equal(denied.asked.length, 1);
    assert.doesNotMatch(JSON.stringify(refused.output ?? refused), /ship on Friday/u, "a denied read returns no content");
  } finally {
    await denied.cleanup();
  }
  const t = await setup("allow");
  try {
    const own = await t.read("attachment://current/mine.txt");
    assert.equal(t.asked.length, 0, "the task's own attachment needs no ask");
    assert.match(JSON.stringify(own.output), /my own file/u);
    const foreign = await t.read("attachment://foreign/x.txt");
    assert.match(JSON.stringify(foreign.output ?? foreign), /No task foreign was found in this workspace/u);
  } finally {
    await t.cleanup();
  }
});

test("the Compact profile offers UserTerminalRead so a terminal selection added to chat can be followed up (row 2838)", () => {
  assert.ok(COMPACT_PROFILE_TOOL_NAMES.has("UserTerminalRead"));
});
