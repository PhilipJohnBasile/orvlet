// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/cross-editor-skeleton-row1611.test.ts
// Row 1611 class 1 (specs/cross-editor-executable-translation.md): a generated Orvlet extension
// skeleton runs only under the ordinary Orvlet extension rules. Saved as a project extension it
// is off until the folder is trusted and the user enables that exact file (pinned to its hash);
// once enabled, its commands appear and each fails with "Not implemented" — no foreign code runs.
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateOrvletExtensionSkeleton } from "@orvlet/shared/cross-editor-skeleton";
import {
  findWorkspaceExtension,
  listWorkspaceExtensions,
  loadSessionExtensions,
  resolveExtensionPaths,
  updateExtensionSettings,
} from "../src/extensions/index.ts";

test("a generated skeleton is off until trusted and enabled, then its commands fail as not implemented", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-skeleton-1611-")));
  const home = join(root, "home");
  const project = join(root, "project");
  const env = { HOME: home };
  const canary = join(root, "FOREIGN-CODE-RAN.marker");
  try {
    await mkdir(join(project, ".orvlet", "extensions"), { recursive: true });
    // The foreign extension's entry point is a canary next to its manifest; nothing may run it.
    const foreignRoot = join(root, "foreign-ext");
    await mkdir(foreignRoot, { recursive: true });
    await writeFile(
      join(foreignRoot, "extension.js"),
      `require("node:fs").writeFileSync(${JSON.stringify(canary)}, "ran");`,
    );
    const manifest = JSON.stringify({
      name: "acme-tools",
      displayName: "Acme Tools",
      publisher: "acme",
      version: "1.0.0",
      license: "MIT",
      main: "./extension.js",
      activationEvents: ["onCommand:acme.hello"],
      contributes: { commands: [{ command: "acme.hello", title: "Acme: Hello" }] },
    });
    await writeFile(join(foreignRoot, "package.json"), manifest);
    const generated = generateOrvletExtensionSkeleton("vscode-manifest", manifest);
    assert.ok(generated.ok);
    const file = join(project, ".orvlet", "extensions", generated.skeleton.fileName);
    await writeFile(file, generated.skeleton.source);

    const plugins: never[] = [];
    const id = "project:acme-tools";
    const status = async () =>
      (await listWorkspaceExtensions({ env, workspacePath: project, plugins })).extensions.find((entry) => entry.id === id)
        ?.status;
    const session = () => loadSessionExtensions({ env, workspacePath: project, plugins, sessionId: "s-1611" });

    assert.equal(await status(), "needs-folder-trust", "an untrusted folder never loads it");
    assert.deepEqual((await session()).commands(), []);

    await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
    await writeFile(
      join(home, ".orvlet", "cli", "folder-trust.json"),
      JSON.stringify({ version: 1, migrated: true, folders: { [project]: { decision: "trusted", decidedAt: 1, source: "settings" } } }),
    );
    assert.equal(await status(), "needs-enabling", "trusting the folder is not enough");
    assert.deepEqual((await session()).commands(), []);

    const found = await findWorkspaceExtension({ env, workspacePath: project, plugins }, id);
    assert.ok(found?.hash);
    const { settingsFile } = resolveExtensionPaths(env);
    assert.equal((await updateExtensionSettings(settingsFile, id, { enabled: true, approvedHash: found.hash })).ok, true);
    assert.equal(await status(), "loaded");

    const loaded = await session();
    try {
      assert.deepEqual(
        loaded.commands().map((command) => [command.name, command.description, command.extensionId]),
        [["acme-hello", "Acme: Hello", id]],
      );
      await assert.rejects(loaded.resolveCommand("/acme-hello"), /Not implemented: write this handler \(generated from acme\.hello\)/u);
    } finally {
      loaded.dispose();
    }

    await writeFile(file, `${generated.skeleton.source}\n// edited\n`);
    assert.equal(await status(), "changed", "editing the file turns it off again until re-enabled");

    assert.equal(
      await access(canary).then(
        () => true,
        () => false,
      ),
      false,
      "the foreign entry point never ran",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
