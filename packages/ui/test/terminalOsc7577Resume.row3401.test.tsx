// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3401: xterm OSC 7577 handler, safe handoff target construction, and TerminalOsc7577ResumeBanner.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import xtermHeadless from "@xterm/headless";
import {
  serializeOsc7577Resume,
  type Osc7577ResumePayload,
} from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";
import {
  buildOsc7577ResumeHandoffTarget,
  parseTerminalOsc7577Data,
  registerTerminalOsc7577Handler,
  type Osc7577ResumeHandoffTarget,
} from "../src/terminal/terminalOsc7577Resume.ts";
import { TerminalOsc7577ResumeBanner } from "../src/terminal/TerminalOsc7577ResumeBanner.tsx";

Object.assign(globalThis, { React });
const { Terminal } = xtermHeadless as unknown as typeof import("@xterm/headless");

test("row 3401: xterm OSC 7577 handler parses ST/BEL frames, blocks secrets, and never paints sequences to the buffer", async () => {
  const term = new Terminal({ allowProposedApi: true, cols: 80, rows: 6 });
  const received: Osc7577ResumePayload[] = [];
  let malformedCount = 0;
  const disposable = registerTerminalOsc7577Handler(
    term.parser,
    (payload) => received.push(payload),
    () => {
      malformedCount += 1;
    },
  );

  const stSeq = serializeOsc7577Resume(
    {
      sessionId: "sess-xterm-1",
      profile: "strict",
      toolRestrictions: ["read_file", "grep"],
      cwd: "/Users/dev/repo",
      tokenPresent: true,
    },
    "st",
  );
  const belSeq = serializeOsc7577Resume(
    {
      sessionId: "sess-xterm-2",
      profile: "fast",
      toolRestrictions: [],
      tokenPresent: false,
    },
    "bel",
  );

  // Valid ST, valid BEL, and rejected secret-bearing / malformed frames must all be consumed cleanly.
  const secretAttempt = "\u001b]7577;session=s3;profile=fast;token=TOP_SECRET_TOKEN\u0007";
  const envSecretAttempt = "\u001b]7577;session=s4;profile=fast;OSC7577_TOKEN=RAW_SECRET\u001b\\";
  const invalidSegment = "\u001b]7577;session=bad session;profile=fast\u0007";

  await new Promise<void>((resolve) =>
    term.write(`A${stSeq}B${secretAttempt}C${envSecretAttempt}D${invalidSegment}E${belSeq}F`, resolve),
  );

  const line0 = term.buffer.active.getLine(0)?.translateToString(true) ?? "";
  assert.equal(line0, "ABCDEF", "neither valid nor secret-bearing OSC 7577 frames paint into xterm");
  assert.equal(line0.includes("TOP_SECRET_TOKEN"), false);
  assert.equal(line0.includes("RAW_SECRET"), false);
  assert.equal(malformedCount, 3);
  assert.deepEqual(received, [
    {
      sessionId: "sess-xterm-1",
      profile: "strict",
      toolRestrictions: ["read_file", "grep"],
      cwd: "/Users/dev/repo",
      tokenPresent: true,
    },
    {
      sessionId: "sess-xterm-2",
      profile: "fast",
      toolRestrictions: [],
      tokenPresent: false,
    },
  ]);

  assert.equal(parseTerminalOsc7577Data("session=ok;profile=fast;token=leak"), null);
  assert.equal(parseTerminalOsc7577Data("session=ok\nrm -rf /;profile=fast"), null);

  disposable.dispose();
  term.dispose();
});

test("row 3401: buildOsc7577ResumeHandoffTarget preserves remote workspace identity without merging by local path", () => {
  const localTarget = buildOsc7577ResumeHandoffTarget(
    {
      sessionId: "sess-local-7",
      profile: "default",
      toolRestrictions: ["read_file"],
      cwd: "/Users/dev/app",
      tokenPresent: true,
    },
    { workspaceKey: "/Users/dev/app", cwd: "/Users/dev/app" },
  );
  assert.equal(localTarget.workspacePath, "/Users/dev/app");
  assert.equal(localTarget.workspaceIdentity, undefined);

  const remoteKey = "remote:ssh:build.internal:22:dev:/srv/app";
  const remoteTarget = buildOsc7577ResumeHandoffTarget(
    {
      sessionId: "sess-remote-9",
      profile: "strict",
      toolRestrictions: [],
      cwd: "/srv/app",
      tokenPresent: false,
    },
    { workspaceKey: remoteKey, cwd: "/srv/app" },
  );
  assert.equal(remoteTarget.workspaceIdentity, remoteKey);
  assert.equal(remoteTarget.workspacePath, "/srv/app");
});

test("row 3401: TerminalOsc7577ResumeBanner renders accessible status and triggers resume or dismiss", async () => {
  const target: Osc7577ResumeHandoffTarget = {
    sessionId: "sess-banner-42",
    profile: "strict",
    toolRestrictions: ["read_file", "grep"],
    cwd: "/Users/dev/repo",
    tokenPresent: true,
    workspacePath: "/Users/dev/repo",
  };

  let resumedTarget: Osc7577ResumeHandoffTarget | null = null;
  let dismissed = 0;
  const container = testDom.window.document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <TerminalOsc7577ResumeBanner
          target={target}
          onResume={(chosen) => {
            resumedTarget = chosen;
          }}
          onDismiss={() => {
            dismissed += 1;
          }}
        />,
      );
    });

    const banner = container.querySelector<HTMLElement>('[data-testid="terminal-osc7577-resume-banner"]');
    assert.ok(banner, "resume banner renders");
    assert.equal(banner.getAttribute("role"), "status");
    assert.equal(banner.getAttribute("data-osc7577-session"), "sess-banner-42");
    assert.equal(banner.getAttribute("data-osc7577-profile"), "strict");
    assert.match(banner.textContent ?? "", /sess-banner-42/);
    assert.match(banner.textContent ?? "", /2 tool restrictions/);

    const acceptBtn = container.querySelector<HTMLButtonElement>('[data-testid="terminal-osc7577-resume-accept"]');
    const dismissBtn = container.querySelector<HTMLButtonElement>('[data-testid="terminal-osc7577-resume-dismiss"]');
    assert.ok(acceptBtn && dismissBtn);

    await act(async () => {
      acceptBtn.click();
      dismissBtn.click();
    });

    assert.deepEqual(resumedTarget, target);
    assert.equal(dismissed, 1);
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});
