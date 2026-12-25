// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-agent-profile-refresh.row2585.test.ts
// specs/agent-profiles.md, "Live refresh of generation defaults": a saved edit changes only the task's
// generation defaults. Tools and read-only stay as the snapshot set them; an unchanged or deleted profile
// refreshes nothing.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  establishSessionAgentProfile,
  readSessionAgentProfile,
  refreshSessionAgentProfileDefaults,
} from "../src/orvlet-protocol/session-agent-profile.ts";

test("a saved edit refreshes only the generation defaults of the task snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-profile-refresh-"));
  const cli = join(root, "cli");
  const project = join(root, "project");
  await mkdir(join(project, ".orvlet", "agents"), { recursive: true });
  const file = join(project, ".orvlet", "agents", "spec.md");
  try {
    await writeFile(file, "---\nname: spec\ndescription: Spec\ntools: Read\nspeculation: off\n---\nBody.\n");
    const base = { cliStorageRoot: cli, storageRoot: cli, sessionId: "sess_refresh", workingDirectory: project };
    const created = await establishSessionAgentProfile({ ...base, requestedId: "custom:spec", resume: false });
    assert.equal(created?.generationDefaults?.speculation, "off");
    assert.deepEqual(created?.toolAllowlist, ["Read"]);

    // Nothing changed: no refresh.
    assert.equal(await refreshSessionAgentProfileDefaults(base), null);

    // The user saves speculation: self and also widens the tool list in the file.
    await writeFile(file, "---\nname: spec\ndescription: Spec\nspeculation: self\n---\nAnything.\n");
    const merged = await refreshSessionAgentProfileDefaults(base);
    assert.equal(merged?.generationDefaults?.speculation, "self");
    assert.deepEqual(merged?.toolAllowlist, ["Read"], "the task keeps its restrictions");
    assert.equal((await readSessionAgentProfile(cli, "sess_refresh"))?.generationDefaults?.speculation, "self");

    // The same saved value again: nothing to apply.
    assert.equal(await refreshSessionAgentProfileDefaults(base), null);

    // A deleted profile leaves the task on its snapshot.
    await rm(file);
    assert.equal(await refreshSessionAgentProfileDefaults(base), null);
    assert.equal((await readSessionAgentProfile(cli, "sess_refresh"))?.generationDefaults?.speculation, "self");

    // A task without a profile snapshot has nothing to refresh.
    assert.equal(await refreshSessionAgentProfileDefaults({ ...base, sessionId: "sess_none" }), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
