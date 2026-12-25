import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_BROWSER_AGENT_PERMISSIONS, updateBrowserAgentSite } from "@orvlet/shared/browser-agent-permissions";
import { createSystemService } from "../src/system/systemService.js";

// specs/browser-use.md, "Agent browser permissions": the Host writes the user-level file atomically,
// validates what it writes and never replaces a file it cannot read back.
test("browser agent permissions: default, saved and read back, invalid input refused, broken file kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-browser-agent-"));
  try {
    const path = join(base, "cli", "browser-agent-permissions.json");
    const service = createSystemService({ browserAgentPermissionsPath: path });
    const initial = await service.getBrowserAgentPermissions!();
    assert.deepEqual(initial.permissions, DEFAULT_BROWSER_AGENT_PERMISSIONS);
    assert.equal(initial.error, undefined);

    let next = { ...initial.permissions, defaults: { ...initial.permissions.defaults, download: "block" as const } };
    next = updateBrowserAgentSite(next, "example.com", "download", "allow");
    next = updateBrowserAgentSite(next, "example.com", "upload", "block");
    const saved = await service.setBrowserAgentPermissions!(next);
    assert.deepEqual(saved.permissions, next);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), next);
    assert.deepEqual((await createSystemService({ browserAgentPermissionsPath: path }).getBrowserAgentPermissions!()).permissions, next);

    // Removing the site's exceptions restores the defaults.
    const restored = await service.setBrowserAgentPermissions!(updateBrowserAgentSite(updateBrowserAgentSite(next, "example.com", "download", null), "example.com", "upload", null));
    assert.deepEqual(restored.permissions.sites, {});

    await assert.rejects(service.setBrowserAgentPermissions!({ ...next, defaults: { ...next.defaults, browse: "sometimes" } } as never));
    await assert.rejects(service.setBrowserAgentPermissions!({ ...next, sites: { "Not A Host!": { browse: "ask" } } } as never));

    await writeFile(path, "{ not json");
    const broken = await service.getBrowserAgentPermissions!();
    assert.match(broken.error ?? "", /not valid JSON/u);
    await assert.rejects(service.setBrowserAgentPermissions!(next), /Fix or remove/u);
    assert.equal(await readFile(path, "utf8"), "{ not json");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
