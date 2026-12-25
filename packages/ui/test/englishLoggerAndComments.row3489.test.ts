// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3489: regression guard against residual machine-translated logger messages and comments.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

const AUDITED_FILES: ReadonlyArray<{
  readonly path: string;
  readonly forbidden: readonly RegExp[];
}> = [
  {
    path: "packages/ui/src/settings/ShortcutSettingsSection.tsx",
    forbidden: [
      /Save the fast key link failure/u,
      /Article 1 of the list/u,
      /Replace the entry into force list/u,
      /With line-in recording interdependent/u,
      /armed style interdependent/u,
    ],
  },
  {
    path: "packages/ui/src/v4/composer/useComposerAttachments.ts",
    forbidden: [
      /Identify the cutting panel more payload/u,
      /The Distance ServiceAccessor/u,
      /Change of Genations/u,
      /white burning once re-transmission quota/u,
      /The border must be transferred Submission/u,
    ],
  },
  {
    path: "packages/desktop/src/main/taskRealtimeBus.ts",
    forbidden: [
      /Single time mirror batch When I was too big/u,
      /cannot be abandoned owner of mirror seq/u,
      /Synthetic superstitious op/u,
    ],
  },
  {
    path: "packages/ui/src/ChatErrorBanner.tsx",
    forbidden: [
      /It can only be copied before the error is broken TraceID/u,
      /Detailed before entered banner In the opening/u,
      /Mistakes are unusual and cannot be passed Radix Tooltip/u,
      /United to Button After the component/u,
    ],
  },
  {
    path: "packages/ui/src/v4/ConversationComposer.tsx",
    forbidden: [
      /The draft editorState The succession failure/u,
      /The draft editorState Restore failure, refining text/u,
      /\[v4-composer\] sending failure:/u,
      /All links \(options\)\/paste\/withdrawn/u,
      /Automatic Focus \(New Construction Task\)/u,
      /Sending Successful: This Sending Is Arrested/u,
      /composer must be kept charged/u,
    ],
  },
];

test("row 3489: audited UI and Main files contain clean English logger strings and comments", async () => {
  for (const entry of AUDITED_FILES) {
    const source = await readFile(resolve(REPO_ROOT, entry.path), "utf8");
    for (const pattern of entry.forbidden) {
      assert.equal(
        pattern.test(source),
        false,
        `Found residual machine-translated text matching ${pattern} in ${entry.path}`,
      );
    }
  }
});
