// Read-only desktop listings of plugin skills and commands stay inside the plugin root, including
// after realpath (specs/plugin-sources.md).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  pluginRealPathStaysWithin,
  resolvePluginContainedPath,
} from "../src/plugins/pluginPathContainment.js";

async function writeText(path: string, content: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

async function writeSkill(dir: string, name: string): Promise<void> {
  await writeText(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} skill\n---\n\nBody.\n`,
  );
}

async function withTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-plugin-containment-"));
  try {
    await run(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

test("resolvePluginContainedPath rejects absolute, home, drive, UNC and traversal paths", async () => {
  await withTempRoot(async (root) => {
    const plugin = join(root, "plugin");
    await mkdir(join(plugin, "skills"), { recursive: true });
    for (const raw of ["/etc", "~/secrets", "C:\\Windows", "c:relative", "\\\\host\\share"]) {
      assert.deepEqual(
        await resolvePluginContainedPath(plugin, raw),
        {
          ok: false,
          reason: "absolute",
        },
        raw,
      );
    }
    for (const raw of ["..", "../outside", "skills/../../outside"]) {
      assert.deepEqual(
        await resolvePluginContainedPath(plugin, raw),
        {
          ok: false,
          reason: "traversal",
        },
        raw,
      );
    }
    assert.deepEqual(await resolvePluginContainedPath(plugin, "./skills"), {
      ok: true,
      path: join(plugin, "skills"),
    });
    // Missing paths are allowed when their nearest existing ancestor is inside the root.
    assert.deepEqual(await resolvePluginContainedPath(plugin, "missing/deeper"), {
      ok: true,
      path: join(plugin, "missing", "deeper"),
    });
  });
});

test("symbolic links are followed only when their target stays inside the plugin root", async () => {
  await withTempRoot(async (root) => {
    const plugin = join(root, "plugin");
    const outside = join(root, "outside");
    await writeText(join(outside, "credentials.md"), "secret\n");
    await writeText(join(plugin, "shared", "own.md"), "own\n");
    await symlink(join(outside, "credentials.md"), join(plugin, "leak.md"), "file");
    await symlink(outside, join(plugin, "linked-dir"), "dir");
    await symlink(join(plugin, "missing-target"), join(plugin, "dangling.md"), "file");
    await symlink("shared/own.md", join(plugin, "internal.md"), "file");
    await symlink("shared", join(plugin, "internal-dir"), "dir");

    assert.equal(await pluginRealPathStaysWithin(plugin, join(plugin, "leak.md")), false);
    assert.equal(await pluginRealPathStaysWithin(plugin, join(plugin, "linked-dir")), false);
    assert.equal(
      await pluginRealPathStaysWithin(plugin, join(plugin, "linked-dir", "credentials.md")),
      false,
    );
    // A missing path below an escaping directory link is judged by that link.
    assert.equal(
      await pluginRealPathStaysWithin(plugin, join(plugin, "linked-dir", "new.md")),
      false,
    );
    assert.equal(await pluginRealPathStaysWithin(plugin, join(plugin, "dangling.md")), false);
    assert.equal(await pluginRealPathStaysWithin(plugin, join(plugin, "internal.md")), true);
    assert.equal(
      await pluginRealPathStaysWithin(plugin, join(plugin, "internal-dir", "own.md")),
      true,
    );
    assert.deepEqual(await resolvePluginContainedPath(plugin, "linked-dir"), {
      ok: false,
      reason: "symlink",
    });
    assert.deepEqual(await resolvePluginContainedPath(plugin, "internal-dir"), {
      ok: true,
      path: join(plugin, "internal-dir"),
    });
  });
});

test("the desktop skill and command listings never show files from outside a plugin", async () => {
  await withTempRoot(async (root) => {
    const home = join(root, "home");
    const plugin = join(root, "plugin");
    const outside = join(root, "outside");
    const linkedPlugin = join(root, "linked-plugin");
    const workspace = join(root, "workspace");
    await mkdir(workspace, { recursive: true });

    // Files outside every plugin that an escaping link would expose.
    await writeSkill(join(outside, "skills", "stolen"), "stolen");
    await writeSkill(join(outside, "single-skill"), "single-stolen");
    await writeText(
      join(outside, "credentials.md"),
      "---\ndescription: credentials\n---\nsecret\n",
    );
    await writeText(
      join(outside, "commands", "outside-command.md"),
      "---\ndescription: x\n---\nx\n",
    );
    await writeText(join(outside, "_meta.json"), JSON.stringify({ slug: "leaked-slug" }));

    // A plugin mixing legitimate internal links with escaping and dangling ones.
    await writeText(
      join(plugin, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "mixed", skills: ["./declared-escape", "./declared-internal"] }),
    );
    await writeSkill(join(plugin, "skills", "own"), "own");
    await writeSkill(join(plugin, "library", "shared"), "shared-internal");
    await symlink(
      join(plugin, "library", "shared"),
      join(plugin, "skills", "internal-dir-link"),
      "dir",
    );
    await symlink(
      join(outside, "single-skill"),
      join(plugin, "skills", "escaping-dir-link"),
      "dir",
    );
    await mkdir(join(plugin, "skills", "file-link"), { recursive: true });
    await symlink(
      join(outside, "single-skill", "SKILL.md"),
      join(plugin, "skills", "file-link", "SKILL.md"),
      "file",
    );
    await writeSkill(join(plugin, "skills", "meta-link"), "meta-link");
    await symlink(
      join(outside, "_meta.json"),
      join(plugin, "skills", "meta-link", "_meta.json"),
      "file",
    );
    await mkdir(join(plugin, "skills", "dangling"), { recursive: true });
    await symlink(
      join(plugin, "nowhere", "SKILL.md"),
      join(plugin, "skills", "dangling", "SKILL.md"),
      "file",
    );
    await symlink(join(outside, "skills"), join(plugin, "declared-escape"), "dir");
    await symlink("library", join(plugin, "declared-internal"), "dir");

    await writeText(join(plugin, "commands", "own.md"), "---\ndescription: own\n---\nOwn.\n");
    await writeText(join(plugin, "shared-command.md"), "---\ndescription: shared\n---\nShared.\n");
    await symlink(join(outside, "credentials.md"), join(plugin, "commands", "leak.md"), "file");
    await symlink("../shared-command.md", join(plugin, "commands", "shared.md"), "file");
    await symlink(join(plugin, "nowhere.md"), join(plugin, "commands", "dangling.md"), "file");
    await symlink(join(outside, "commands"), join(plugin, "commands", "linked-dir"), "dir");

    // A plugin whose default skills/ and commands/ directories are themselves escaping links.
    await writeText(
      join(linkedPlugin, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "linked-roots" }),
    );
    await symlink(join(outside, "skills"), join(linkedPlugin, "skills"), "dir");
    await symlink(join(outside, "commands"), join(linkedPlugin, "commands"), "dir");

    await writeText(
      join(home, ".orvlet", "cli", "config.json"),
      JSON.stringify({
        plugins: { dirs: [plugin, linkedPlugin] },
        storage: { dir: join(home, ".orvlet") },
      }),
    );

    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const { createSkillsService } = await import("../src/skills/skillsService.js");
      const { createCommandsService } = await import("../src/commands/commandsService.js");

      const skills = await createSkillsService({ isDesktopRuntime: false }).list({
        workspacePath: workspace,
      });
      const pluginSkills = skills.skills.filter((skill) => skill.scope === "plugin");
      assert.deepEqual(pluginSkills.map((skill) => `${skill.pluginId}:${skill.name}`).sort(), [
        "mixed@inline:meta-link",
        "mixed@inline:own",
        "mixed@inline:shared-internal",
      ]);
      for (const skill of pluginSkills) {
        assert.ok(!skill.path.startsWith(outside), skill.path);
        assert.notEqual(skill.metadata?.slug, "leaked-slug");
      }
      assert.ok(
        skills.diagnostics.some((item) => /escapes its plugin root/u.test(item.message)),
        JSON.stringify(skills.diagnostics),
      );

      const commands = await createCommandsService().list({ workspacePath: workspace });
      const pluginCommands = commands.commands.filter((command) => command.source === "plugin");
      assert.deepEqual(pluginCommands.map((command) => command.name).sort(), ["/own", "/shared"]);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });
});
