// The `restricted-import` architecture rule (specs/desktop-build-contract.md, small preloads).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse as parseYaml } from "yaml";
// @ts-expect-error -- plain ESM script without type declarations
import { moduleSpecifiersOf, restrictedImportViolations } from "../scripts/architecture/restricted-import-rule.mjs";

const violation = (item: Record<string, unknown>) => item;

test("finds the root in value, type, re-export, dynamic and require positions", () => {
  const cases = [
    `import { PlatformChannels } from "@orvlet/shared";`,
    `import type { StorageUsageSnapshot } from "@orvlet/shared";`,
    `export { PlatformChannels } from "@orvlet/shared";`,
    `const m = await import("@orvlet/shared");`,
    `type T = import("@orvlet/shared").ResourceUsageSnapshot;`,
    `const m = require("@orvlet/shared");`,
  ];
  for (const source of cases) {
    const specifiers = moduleSpecifiersOf("case.ts", source).map((item: { specifier: string }) => item.specifier);
    assert.deepEqual(specifiers, ["@orvlet/shared"], source);
  }
  assert.deepEqual(
    moduleSpecifiersOf("ok.ts", `import { PlatformChannels } from "@orvlet/shared/channels";\n// from "@orvlet/shared"\n`).map(
      (item: { specifier: string }) => item.specifier,
    ),
    ["@orvlet/shared/channels"],
  );
});

test("fails a listed file that imports the root and passes one that uses a subpath", async () => {
  const root = await mkdtemp(join(tmpdir(), "restricted-import-rule-"));
  try {
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "bad.ts"), `import { a } from "x/sub";\nimport { PlatformChannels } from "@orvlet/shared";\n`);
    await writeFile(join(root, "src", "good.ts"), `import { PlatformChannels } from "@orvlet/shared/channels";\n`);
    const policy = (paths: string[]) => ({
      restrictedImports: [{ paths, forbid: ["@orvlet/shared"], reason: "small preloads use subpaths" }],
    });
    const found = await restrictedImportViolations({ cwd: root, policy: policy(["src/bad.ts", "src/good.ts"]), violation });
    assert.equal(found.length, 1);
    assert.equal(found[0].rule, "restricted-import");
    assert.equal(found[0].detail, "2:@orvlet/shared");
    assert.deepEqual(await restrictedImportViolations({ cwd: root, policy: policy(["src/good.ts"]), violation }), []);
    await assert.rejects(
      restrictedImportViolations({ cwd: root, policy: { restrictedImports: [{ paths: ["src/good.ts"], forbid: ["x"], reason: " " }] }, violation }),
      /need paths, forbid and a reason/u,
    );
    await assert.rejects(restrictedImportViolations({ cwd: root, policy: policy(["src/missing.ts"]), violation }), /missing file/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a folder/** path checks every non-test source file under the folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "restricted-import-rule-"));
  try {
    await mkdir(join(root, "src", "host", "nested"), { recursive: true });
    await writeFile(join(root, "src", "host", "a.ts"), `import { x } from "@orvlet/shared/channels";\n`);
    await writeFile(join(root, "src", "host", "nested", "b.tsx"), `export type T = import("@orvlet/shared").Platform;\n`);
    await writeFile(join(root, "src", "host", "nested", "b.test.ts"), `import { y } from "@orvlet/shared";\n`);
    const policy = { restrictedImports: [{ paths: ["src/host/**"], forbid: ["@orvlet/shared"], reason: "subpaths only" }] };
    const found = await restrictedImportViolations({ cwd: root, policy, violation });
    assert.deepEqual(found.map((item) => [item.file.split("/src/")[1], item.detail]), [["host/nested/b.tsx", "1:@orvlet/shared"]]);
    await assert.rejects(
      restrictedImportViolations({ cwd: root, policy: { restrictedImports: [{ paths: ["src/missing/**"], forbid: ["x"], reason: "r" }] }, violation }),
      /missing folder/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the checked-in small preloads satisfy the checked-in policy", async () => {
  const cwd = join(import.meta.dirname, "..");
  const policy = parseYaml(await readFile(join(cwd, "architecture-policy.yaml"), "utf8"));
  const listed = policy.restrictedImports.flatMap((entry: { paths: string[] }) => entry.paths);
  assert.ok(listed.includes("packages/desktop/src/preload/embeddedBrowserJavaScriptDialog.ts"));
  assert.ok(listed.includes("packages/desktop/src/preload/resourceManager.ts"));
  assert.deepEqual(await restrictedImportViolations({ cwd, policy, violation }), []);
});
