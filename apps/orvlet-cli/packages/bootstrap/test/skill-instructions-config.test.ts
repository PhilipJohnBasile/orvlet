import assert from "node:assert/strict";
import test from "node:test";
import { DefaultRuntimeConfig } from "@orvlet/contracts";
import { resolveAppRuntimeConfig } from "../src/app/runtime-config.ts";

function resolve(includeInstructions: boolean, skillInstructionsEnabled?: boolean) {
  return resolveAppRuntimeConfig({
    cliStorageRoot: "/isolated/cli",
    subagentOutputRootDir: "/isolated/cli/agents",
    workingDirectory: "/isolated/project",
    configResult: {
      sources: { user: {} },
      config: {
        ...DefaultRuntimeConfig,
        skills: { ...DefaultRuntimeConfig.skills, includeInstructions },
      },
    } as never,
    options: { resume: true, runtimeConfig: { skillInstructionsEnabled } } as never,
  }).runtimeConfig;
}

test("bootstrap maps saved skill instructions and keeps the declared default enabled", () => {
  assert.equal(DefaultRuntimeConfig.skills.includeInstructions, true);
  assert.equal(resolve(true).skillInstructionsEnabled, true);
  assert.equal(resolve(false).skillInstructionsEnabled, false);
});

test("explicit API runtime settings override the merged file setting without changing discovery", () => {
  for (const saved of [false, true])
    for (const api of [false, true]) {
      const config = resolve(saved, api);
      assert.equal(config.skillInstructionsEnabled, api);
      assert.equal(config.skillMetadataBudget, DefaultRuntimeConfig.skills.metadataBudget);
      assert.equal(config.toolDisallowlist?.includes("Skill") ?? false, false);
    }
});
