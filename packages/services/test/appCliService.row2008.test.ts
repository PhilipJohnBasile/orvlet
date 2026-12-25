// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/appCliService.row2008.test.ts
// specs/app-cli-generation.md, "Where the user finds it": the Host-facing IAppCliService previews the exact
// bytes, writes them under the project the Host is given, and refuses a missing or relative project.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceChannels } from "@orvlet/shared";
import type { AppCliPlan } from "@orvlet/shared/app-cli-generation";
import { IAppCliService } from "../src/app-cli/appCliContract.js";
import { createAppCliService } from "../src/app-cli/appCliService.js";

const PLAN: AppCliPlan = {
  appName: "Reports",
  actions: [{ name: "export-doc", description: "Export", command: 'open -a Reports --args --export "$1"', needsApproval: true }],
};

test("the service is addressed on its own channel", () => {
  assert.equal(IAppCliService.channelName, ServiceChannels.AppCli);
  assert.equal(ServiceChannels.AppCli, "app-cli");
});

test("preview equals the written bytes and generate writes under the given project", async () => {
  const project = await mkdtemp(join(tmpdir(), "orvlet-app-cli-service-"));
  try {
    const service = createAppCliService();
    const preview = await service.preview({ plan: PLAN });
    assert.ok("files" in preview, JSON.stringify(preview));
    if (!("files" in preview)) return;
    assert.deepEqual(await readdir(project), [], "preview writes nothing");
    const result = await service.generate({ workspacePath: project, plan: PLAN });
    assert.ok("written" in result, JSON.stringify(result));
    if (!("written" in result)) return;
    assert.deepEqual(result.written, preview.files.map((file) => file.path));
    for (const file of preview.files) assert.equal(await readFile(join(project, file.path), "utf8"), file.content);
    assert.equal((await stat(join(project, ".orvlet/app-cli/reports-cli"))).mode & 0o777, 0o755);
    assert.equal((await stat(join(project, ".orvlet/skills/reports-cli/SKILL.md"))).mode & 0o777, 0o644);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("a missing or relative project writes nothing, and an invalid plan reports its problems", async () => {
  const service = createAppCliService();
  assert.deepEqual(await service.generate({ workspacePath: "", plan: PLAN }), { reason: "Open a local project before generating a CLI." });
  assert.deepEqual(await service.generate({ workspacePath: "relative/dir", plan: PLAN }), { reason: "Open a local project before generating a CLI." });
  const project = await mkdtemp(join(tmpdir(), "orvlet-app-cli-service-bad-"));
  try {
    const bad = await service.generate({ workspacePath: project, plan: { appName: "", actions: [] } });
    assert.ok("reason" in bad && bad.reason.length > 0);
    assert.deepEqual(await readdir(project), []);
    const badPreview = await service.preview({ plan: { appName: "X", actions: [{ name: "a", description: "", command: "one\ntwo" }] } });
    assert.ok("reason" in badPreview);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});
