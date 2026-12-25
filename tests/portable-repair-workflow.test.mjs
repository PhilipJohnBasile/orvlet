import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportRepairWorkflow } from "../scripts/export-repair-workflow.mjs";

for (const target of ["orvlet", "codex", "claude", "antigravity"]) {
  test(`${target} export preserves the same portable skill and both licenses with verified native paths`, async () => {
    const root = await mkdtemp(join(tmpdir(), "orvlet-repair-export-"));
    try {
      const output = join(root, target);
      const result = await exportRepairWorkflow({ target, output });
      const actual = JSON.parse(await readFile(join(output, "export.json"), "utf8"));
      assert.deepEqual(actual, result);
      for (const entry of result.files) {
        const bytes = await readFile(join(output, entry.path));
        assert.equal(bytes.length, entry.bytes);
        assert.equal(createHash("sha256").update(bytes).digest("hex"), entry.sha256);
      }
      for (const name of ["SKILL.md", "LICENSE", "AGYSTACK-LICENSE.txt", "NOTICE.md"]) {
        assert.deepEqual(await readFile(join(output, "skills/orvlet-repair", name)),
          await readFile(new URL(`../.agents/skills/orvlet-repair/${name}`, import.meta.url)));
      }
      const manifestPath = target === "antigravity" ? "plugin.json" : `.${target === "claude" ? "claude" : target === "codex" ? "codex" : "orvlet"}-plugin/plugin.json`;
      const native = JSON.parse(await readFile(join(output, manifestPath), "utf8"));
      assert.equal(native.name, "orvlet-repair");
      assert.equal(result.version, "2026.10.5.1");
      assert.equal(result.license, "Apache-2.0 AND MIT");
      if (target === "antigravity") {
        // Its native schema forbids extra fields; export metadata retains release and licenses.
        assert.deepEqual(Object.keys(native).sort(), ["description", "name"]);
        assert.equal(typeof native.description, "string");
      } else {
        assert.equal(native.version, "2026.10.5.1");
        assert.equal(native.license, "Apache-2.0 AND MIT");
      }
      assert.equal(native.mcpServers, undefined); assert.equal(native.hooks, undefined);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test("existing output is refused without changing any user file", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-repair-existing-"));
  try {
    const sentinel = Buffer.from("Existing user export\n");
    await writeFile(join(root, "keep.txt"), sentinel);
    await assert.rejects(exportRepairWorkflow({ target: "codex", output: root }), { code: "EEXIST" });
    assert.deepEqual(await readFile(join(root, "keep.txt")), sentinel);
    await assert.rejects(readFile(join(root, "export.json")), { code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("invalid target and relative output refuse before filesystem writes", async () => {
  await assert.rejects(exportRepairWorkflow({ target: "other", output: "/unused" }), /Choose a target/);
  await assert.rejects(exportRepairWorkflow({ target: "codex", output: "relative" }), /absolute path/);
});
