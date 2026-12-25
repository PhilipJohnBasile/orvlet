// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU unit tests for PTY `OSC 7577` stream interception, coalescer wiring, and child env
// token scrubbing (#3401, specs/council-cpu-cli-proof-and-owner-preflight.md).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { IPty } from "node-pty";
import {
  OSC7577_TOKEN_ENV_VAR,
  serializeOsc7577Resume,
  type Osc7577ResumePayload,
} from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";
import {
  OSC7577_MAX_SEQUENCE_CHARS,
  createOsc7577StreamInterceptor,
  type Osc7577MalformedReason,
} from "../src/terminal/osc7577StreamInterceptor.js";
import { createPtyOutputCoalescer } from "../src/terminal/ptyOutputCoalescer.js";
import { probeTerminalHost } from "../src/terminal/terminalHost/terminalHostClient.js";
import { runTerminalHostServer } from "../src/terminal/terminalHost/terminalHostServer.js";

test("#3401 osc7577StreamInterceptor reassembles split-chunk ST and BEL frames while preserving normal ANSI/OSC 0 output", () => {
  const resumes: Osc7577ResumePayload[] = [];
  const malformed: Osc7577MalformedReason[] = [];
  const interceptor = createOsc7577StreamInterceptor({
    onResume: (payload) => resumes.push(payload),
    onMalformed: (reason) => malformed.push(reason),
  });

  const stSeq = serializeOsc7577Resume(
    {
      sessionId: "sess-st-1",
      profile: "strict-local",
      toolRestrictions: ["read_file", "run_tests"],
      cwd: "/Users/dev/project",
      tokenPresent: true,
    },
    "st",
  );
  const belSeq = serializeOsc7577Resume(
    {
      sessionId: "sess-bel-2",
      profile: "default",
      toolRestrictions: [],
      tokenPresent: false,
    },
    "bel",
  );

  // Interleave normal CSI color, OSC 0 window title, and byte-by-byte split OSC 7577 frames.
  const combined =
    "\u001b[32mhello \u001b]0;Window Title\u0007" +
    stSeq +
    "middle " +
    belSeq +
    "\u001b[0mworld";

  let visible = "";
  for (let i = 0; i < combined.length; i += 3) {
    visible += interceptor.push(combined.slice(i, i + 3));
  }
  visible += interceptor.flush();

  assert.equal(visible, "\u001b[32mhello \u001b]0;Window Title\u0007middle \u001b[0mworld");
  assert.deepEqual(malformed, []);
  assert.equal(resumes.length, 2);
  assert.deepEqual(resumes[0], {
    sessionId: "sess-st-1",
    profile: "strict-local",
    toolRestrictions: ["read_file", "run_tests"],
    cwd: "/Users/dev/project",
    tokenPresent: true,
  });
  assert.deepEqual(resumes[1], {
    sessionId: "sess-bel-2",
    profile: "default",
    toolRestrictions: [],
    tokenPresent: false,
  });
});

test("#3401 osc7577StreamInterceptor strips rejected secret-bearing payloads and bounds unterminated escapes", () => {
  const resumes: Osc7577ResumePayload[] = [];
  const malformed: Osc7577MalformedReason[] = [];
  const interceptor = createOsc7577StreamInterceptor({
    onResume: (payload) => resumes.push(payload),
    onMalformed: (reason) => malformed.push(reason),
  });

  // Secret token smuggling inside terminated OSC 7577 must be rejected AND stripped from scrollback.
  const secretSmuggle =
    "before\u001b]7577;session=s1;profile=p1;token=SUPER_SECRET_123\u0007" +
    "\u001b]7577;session=s2;profile=p1;OSC7577_TOKEN=ANOTHER_SECRET\u001b\\after";
  const out1 = interceptor.push(secretSmuggle);
  assert.equal(out1, "beforeafter");
  assert.equal(out1.includes("SUPER_SECRET_123"), false);
  assert.equal(out1.includes("ANOTHER_SECRET"), false);
  assert.equal(resumes.length, 0);
  assert.deepEqual(malformed, ["rejected_payload", "rejected_payload"]);

  // Oversized unterminated OSC 7577 cannot stall the stream indefinitely.
  const oversized = `\u001b]7577;session=${"x".repeat(OSC7577_MAX_SEQUENCE_CHARS + 32)}`;
  const out2 = interceptor.push(oversized);
  assert.ok(out2.length > OSC7577_MAX_SEQUENCE_CHARS);
  assert.equal(interceptor.hasPending, false);
  assert.equal(malformed.at(-1), "sequence_too_long");

  // Unexpected ESC interrupts unclosed OSC 7577 and allows subsequent CSI sequence to survive.
  const interrupted = interceptor.push("\u001b]7577;session=broken\u001b[31mred\u001b[0m");
  assert.equal(interrupted, "\u001b[31mred\u001b[0m");
  assert.equal(malformed.at(-1), "unexpected_escape");
});

test("#3401 createPtyOutputCoalescer intercepts split-chunk OSC 7577 across push() and pushBytes() without leaking into flushed frames", () => {
  const flushed: string[] = [];
  const resumes: Osc7577ResumePayload[] = [];
  const coalescer = createPtyOutputCoalescer({
    onFlush: (chunk) => flushed.push(chunk),
    onOsc7577Resume: (payload) => resumes.push(payload),
    setTimer: (cb) => {
      cb();
      return 1;
    },
    clearTimer: () => undefined,
  });

  const seq = serializeOsc7577Resume(
    {
      sessionId: "pty-resume-42",
      profile: "offline-qwen",
      toolRestrictions: ["read_file"],
      tokenPresent: true,
    },
    "st",
  );
  const bytes = Buffer.from(`prompt$ ${seq}done\r\n`, "utf8");
  // Split right inside the `\x1b]7577;` prefix and right inside the `\x1b\\` ST terminator.
  coalescer.pushBytes(bytes.subarray(0, 11));
  coalescer.pushBytes(bytes.subarray(11, bytes.length - 7));
  coalescer.pushBytes(bytes.subarray(bytes.length - 7));
  coalescer.dispose();

  assert.equal(flushed.join(""), "prompt$ done\r\n");
  assert.equal(resumes.length, 1);
  assert.equal(resumes[0]?.sessionId, "pty-resume-42");
  assert.equal(resumes[0]?.profile, "offline-qwen");
  assert.deepEqual(resumes[0]?.toolRestrictions, ["read_file"]);
});

test("#3401 terminalHostServer scrubs OSC7577_TOKEN from child PTY environments before spawn", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-osc7577-host-"));
  let spawnedEnv: Record<string, string> | undefined;

  const fakePty = (): IPty =>
    ({
      pid: 4242,
      cols: 80,
      rows: 24,
      process: "zsh",
      handleFlowControl: false,
      onData: () => ({ dispose: () => undefined }),
      onExit: () => ({ dispose: () => undefined }),
      resize: () => undefined,
      clear: () => undefined,
      write: () => undefined,
      kill: () => undefined,
      pause: () => undefined,
      resume: () => undefined,
    }) as unknown as IPty;

  const running = await runTerminalHostServer({
    dir,
    idleMs: 60_000,
    emptyExitMs: 60_000,
    loadPty: async () =>
      ({
        spawn: (_shell: string, _args: string[], opts: { env?: Record<string, string> }) => {
          spawnedEnv = { ...opts.env };
          return fakePty();
        },
      }) as unknown as typeof import("node-pty"),
    exit: () => undefined,
  });
  assert.ok(running, "terminal host server failed to start");
  t.after(async () => {
    await running.shutdown("test-end");
    await rm(dir, { recursive: true, force: true });
  });

  const client = await probeTerminalHost(dir);
  assert.ok(client, "terminal host server did not become reachable");
  t.after(() => client.close());

  await client.create({
    workspaceKey: "/tmp/workspace-osc7577",
    cwd: dir,
    cols: 80,
    rows: 24,
    shell: "/bin/sh",
    env: {
      PATH: "/usr/bin:/bin",
      [OSC7577_TOKEN_ENV_VAR]: "top-secret-resume-token",
      osc7577_token: "lowercase-secret-token",
      SAFE_VAR: "keep-me",
    },
  });

  assert.ok(spawnedEnv, "fake node-pty spawn was not invoked");
  assert.equal(spawnedEnv.SAFE_VAR, "keep-me");
  assert.equal(Object.hasOwn(spawnedEnv, OSC7577_TOKEN_ENV_VAR), false);
  assert.equal(Object.hasOwn(spawnedEnv, "osc7577_token"), false);
});

test("#3401 terminalHostServer forwards validated OSC 7577 resume coordinates live and on reattach while stripping scrollback", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-osc7577-wire-"));
  let emitPtyData: ((chunk: string) => void) | null = null;
  let emitPtyExit: ((ev: { exitCode: number }) => void) | null = null;

  const fakePty = (): IPty =>
    ({
      pid: 9191,
      cols: 80,
      rows: 24,
      process: "zsh",
      handleFlowControl: false,
      onData: (cb: (data: string) => void) => {
        emitPtyData = cb;
        return { dispose: () => undefined };
      },
      onExit: (cb: (ev: { exitCode: number }) => void) => {
        emitPtyExit = cb;
        return { dispose: () => undefined };
      },
      resize: () => undefined,
      clear: () => undefined,
      write: () => undefined,
      kill: () => {
        emitPtyExit?.({ exitCode: 0 });
      },
      pause: () => undefined,
      resume: () => undefined,
    }) as unknown as IPty;

  const running = await runTerminalHostServer({
    dir,
    idleMs: 60_000,
    emptyExitMs: 60_000,
    loadPty: async () =>
      ({
        spawn: () => fakePty(),
      }) as unknown as typeof import("node-pty"),
    exit: () => undefined,
  });
  assert.ok(running, "terminal host server failed to start");
  t.after(async () => {
    await running.shutdown("test-end");
    await rm(dir, { recursive: true, force: true });
  });

  const client1 = await probeTerminalHost(dir);
  assert.ok(client1, "connected first client to terminal host");
  t.after(() => client1.close());

  const liveData: string[] = [];
  const liveResumes: Array<{ id: string; payload: Osc7577ResumePayload }> = [];
  client1.onData((_id, data) => liveData.push(data));
  client1.onOsc7577Resume((id, payload) => liveResumes.push({ id, payload }));

  const created = await client1.create({
    workspaceKey: "/repo/osc7577",
    cwd: dir,
    cols: 80,
    rows: 24,
    shell: "/bin/sh",
    env: { PATH: "/usr/bin:/bin", [OSC7577_TOKEN_ENV_VAR]: "NEVER_IN_CHILD" },
  });

  const validSeq = serializeOsc7577Resume(
    {
      sessionId: "sess-host-99",
      profile: "strict",
      toolRestrictions: ["read_file"],
      cwd: "/repo/osc7577",
      tokenPresent: true,
    },
    "st",
  );
  const smuggledSecret = "\u001b]7577;session=bad;profile=fast;token=TOP_SECRET\u0007";

  emitPtyData?.(`prompt$ ${validSeq}${smuggledSecret}ready\r\n`);

  const deadline = Date.now() + 2_000;
  while (liveResumes.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  assert.equal(liveResumes.length, 1);
  assert.equal(liveResumes[0]?.id, created.id);
  assert.deepEqual(liveResumes[0]?.payload, {
    sessionId: "sess-host-99",
    profile: "strict",
    toolRestrictions: ["read_file"],
    cwd: "/repo/osc7577",
    tokenPresent: true,
  });

  const dataDeadline = Date.now() + 2_000;
  while (!liveData.join("").includes("ready") && Date.now() < dataDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(liveData.join(""), "prompt$ ready\r\n");
  assert.equal(liveData.join("").includes("TOP_SECRET"), false);

  client1.detach(created.id);
  const client2 = await probeTerminalHost(dir);
  assert.ok(client2, "connected second client to terminal host");
  t.after(() => client2.close());

  const reattachResumes: Osc7577ResumePayload[] = [];
  client2.onOsc7577Resume((id, payload) => {
    if (id === created.id) reattachResumes.push(payload);
  });

  const attached = await client2.attach(created.id);
  assert.equal(attached.scrollback, "prompt$ ready\r\n");
  assert.equal(attached.scrollback.includes("TOP_SECRET"), false);

  const reattachDeadline = Date.now() + 2_000;
  while (reattachResumes.length === 0 && Date.now() < reattachDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(reattachResumes.length, 1);
  assert.equal(reattachResumes[0]?.sessionId, "sess-host-99");
});
