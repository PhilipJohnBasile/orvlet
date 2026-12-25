import assert from "node:assert/strict";
import test from "node:test";
import { createConfigCliOverrides } from "../src/app/app-config-options.ts";
import type { OrvletAppOptions } from "../src/app/types.ts";

test("dedicated runtime flags win exact fields without resetting same-layer siblings or mutating input", () => {
  const input = {
    configOverrides: {
      permission: { mode: "edit", autoApproveHighRisk: false, allowedTools: ["Read"] },
      ui: { theme: "light", locale: "auto" },
      features: { mcp: false },
    },
    runtimeConfig: { mode: "plan", toolDisallowlist: ["Bash"] },
    uiLocale: "en-US",
  } as OrvletAppOptions;
  const original = structuredClone(input);
  assert.deepEqual(createConfigCliOverrides(input), {
    permission: {
      mode: "plan",
      autoApproveHighRisk: false,
      allowedTools: ["Read"],
      disallowedTools: ["Bash"],
    },
    ui: { theme: "light", locale: "en-US" },
    features: { mcp: false },
  });
  assert.deepEqual(input, original);
  assert.equal(createConfigCliOverrides({} as OrvletAppOptions), undefined);
});
