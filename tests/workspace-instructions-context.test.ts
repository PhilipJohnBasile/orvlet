import assert from "node:assert/strict";
import test from "node:test";
import { ContextBuilder } from "../apps/orvlet-cli/packages/core/src/context/builder.ts";
import type { ContextBuilderConfig } from "../apps/orvlet-cli/packages/core/src/context/types.ts";
import {
  ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS,
  orvletSessionRequestRuntimePreferencesParamsSchema,
  orvletSessionRuntimePreferencesResultSchema,
} from "../packages/shared/src/orvlet-protocol/index.ts";

const HINT =
  "## Project environment\nA dev server for this project is running at http://localhost:5173/.";

function config(overrides: Partial<ContextBuilderConfig> = {}): ContextBuilderConfig {
  return {
    workingDirectory: "/Users/someone/projects/app",
    envInfo: {
      cwd: "/Users/someone/projects/app",
      platform: "darwin",
      shell: "zsh",
      osVersion: "darwin 27.0.0 arm64",
      nodeVersion: "v26.12.0",
      isGitRepository: false,
    } as never,
    presentationSurface: "orvlet_desktop",
    currentDate: "2026-09-25",
    ...overrides,
  };
}

function contextPrefix(overrides: Partial<ContextBuilderConfig>): string {
  const result = new ContextBuilder(config(overrides)).build();
  return (
    result.metaUserAttachments.find((attachment) => attachment.source === "context_prefix")
      ?.content ?? ""
  );
}

function systemText(overrides: Partial<ContextBuilderConfig>): string {
  return new ContextBuilder(config(overrides))
    .build()
    .systemMessages.map((message) => String(message.content))
    .join("");
}

for (const promptProfile of ["full", "compact"] as const) {
  test(`${promptProfile}: workspace instructions are their own titled section before the date`, () => {
    const prefix = contextPrefix({ promptProfile, workspaceInstructions: `  ${HINT}\n` });
    const section = `# Workspace instructions\n${HINT}`;
    assert.ok(prefix.includes(section), prefix);
    assert.ok(prefix.indexOf(section) < prefix.indexOf("# currentDate"));
    // The system prompt prefix is unchanged, so it stays cacheable across sessions.
    assert.equal(systemText({ promptProfile, workspaceInstructions: HINT }), systemText({ promptProfile }));
  });

  test(`${promptProfile}: absent or blank workspace instructions add no section`, () => {
    for (const workspaceInstructions of [undefined, "", " \n\t\u0000 "]) {
      assert.doesNotMatch(
        contextPrefix({ promptProfile, workspaceInstructions }),
        /Workspace instructions/,
      );
    }
  });
}

test("full and compact profiles carry the same workspace instructions text", () => {
  const sectionOf = (promptProfile: "full" | "compact") =>
    new ContextBuilder(config({ promptProfile, workspaceInstructions: HINT }))
      .build()
      .sections.find((section) => section.source === "workspace_instructions")?.content;
  assert.equal(sectionOf("compact"), sectionOf("full"));
});

test("workspace instructions are sanitized and capped", () => {
  const section = new ContextBuilder(
    config({
      workspaceInstructions: `Line\r\none\u0007\u001b[31m\n${"x".repeat(ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS)}`,
    }),
  )
    .build()
    .sections.find((section) => section.source === "workspace_instructions");
  assert.ok(section);
  assert.match(section.content, /^# Workspace instructions\nLine\none\[31m\nx+\n\[truncated\]$/u);
  assert.ok(
    section.content.length <=
      "# Workspace instructions\n".length + ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS,
  );
});

test("the runtime preferences protocol carries the workspace scope and instructions", () => {
  assert.deepEqual(
    orvletSessionRequestRuntimePreferencesParamsSchema.parse({
      sessionId: "s1",
      scope: "runtime-materialization",
      workspacePath: "/work/app",
      workspaceIdentity: "remote:ssh:host:/work/app",
    }),
    {
      sessionId: "s1",
      scope: "runtime-materialization",
      workspacePath: "/work/app",
      workspaceIdentity: "remote:ssh:host:/work/app",
    },
  );
  // Older CLIs send no workspace fields.
  assert.ok(
    orvletSessionRequestRuntimePreferencesParamsSchema.safeParse({
      sessionId: "s1",
      scope: "user-execution",
    }).success,
  );
  // Older Hosts send no instructions.
  assert.equal(
    orvletSessionRuntimePreferencesResultSchema.parse({ nativeSearchEnhancementsEnabled: true })
      .workspaceInstructions,
    undefined,
  );
  assert.equal(
    orvletSessionRuntimePreferencesResultSchema.parse({
      nativeSearchEnhancementsEnabled: true,
      workspaceInstructions: HINT,
    }).workspaceInstructions,
    HINT,
  );
  assert.equal(
    orvletSessionRuntimePreferencesResultSchema.safeParse({
      nativeSearchEnhancementsEnabled: true,
      workspaceInstructions: "x".repeat(ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS + 1),
    }).success,
    false,
  );
});
