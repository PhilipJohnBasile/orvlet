// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Real small local model run of OrvletEmbedHost (specs/embedded-chat-ui.md). Opt-in:
//   ORVLET_EMBED_REAL_MODEL=1 [ORVLET_ENGINE_TEST_BINARY=<release orvlet-engine>] \
//     pnpm exec tsx --test sdk/node/test/embed-host-model.test.ts
// The release Orvlet Engine serves Qwen3-4B-Instruct-2507 (MLX 4-bit) from the Hugging Face cache
// already on this Mac (nothing is downloaded). The real `orvlet acp` reaches it through a loopback
// proxy that adds the engine token, so no key is written into the agent's configuration. The proxy
// records when each streamed chunk arrives.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CLI_BUNDLE, cliBundleAvailable, isolatedEnv, waitFor } from "../../../tests/support/headlessServer.ts";
import { fileEmbedSessionStore, OrvletAcpClient, OrvletEmbedHost, type EmbedEvent, type EmbedResponse } from "../src/index.ts";
import { REAL_MODEL, realModelSkip, startRealModel, type RealModel } from "./support/realModel.ts";

const skip = !cliBundleAvailable ? "no CLI bundle" : await realModelSkip();

test("a real local model behind the embed host streams, asks for approval, cancels and resumes", { skip, timeout: 900_000 }, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-embed-model-")));
  const workspace = join(home, "project");
  await mkdir(workspace, { recursive: true });
  let real: RealModel | undefined;
  const hosts: OrvletEmbedHost[] = [];
  const log: string[] = [];
  try {
    real = await startRealModel();
    await real.configure(home);
    const proxy = real.proxy;
    const env = isolatedEnv(home);
    const store = fileEmbedSessionStore(join(home, "embed-data", "sessions.json"));
    const start = async () => {
      const events: EmbedEvent[] = [];
      const hostRequests: string[] = [];
      const host = new OrvletEmbedHost({
        policy: { cwd: workspace, approvals: "host", attachments: { maxCount: 2, maxBytes: 65_536 }, sessions: "resume", cancel: true, showToolInput: true },
        store,
        hostApproval: (request) => {
          hostRequests.push(`${request.title} ${JSON.stringify(request.rawInput)}`);
          const path = (request.rawInput as { file_path?: unknown } | undefined)?.file_path;
          const allowed = typeof path === "string" && path.startsWith(`${workspace}/`);
          return allowed ? (request.options.find((option) => option.kind === "allow_once")?.optionId ?? null) : null;
        },
      });
      host.attach(await OrvletAcpClient.start({ command: [process.execPath, CLI_BUNDLE], env, cwd: workspace, approvalHandler: host.approvalHandler }));
      hosts.push(host);
      const stamp = Date.now();
      host.subscribe((event) => events.push({ ...event, data: { ...event.data, at: Date.now() - stamp } }));
      let id = 1;
      const ok = async (method: string, params?: Record<string, unknown>) => {
        const response: EmbedResponse = await host.handle({ id: id++, method, ...(params ? { params } : {}) });
        assert.equal(response.ok, true, `${method}: ${JSON.stringify(response)}`);
        return (response as { result: any }).result;
      };
      const turn = async () => {
        const before = events.filter((event) => event.event === "turn_end").length;
        return waitFor(() => events.filter((event) => event.event === "turn_end")[before], 600_000, "turn end");
      };
      return { host, events, hostRequests, ok, turn };
    };

    // 1. Stream an answer that uses an attachment and a tool call the host approves.
    const first = await start();
    const { sessionId } = await first.ok("session.new");
    const target = join(workspace, "codename.txt");
    const ending = first.turn();
    await first.ok("prompt", {
      text: `Use the Write tool to create the file ${target} containing only the project codename from the attached notes. After the tool succeeds, reply with one short sentence that names the codename.`,
      attachments: [{ name: "notes.txt", mimeType: "text/plain", text: "Project notes.\nThe project codename is HERON-1520.\n" }],
    });
    const firstEnd = await ending;
    log.push(`turn 1 stop=${String(firstEnd.data.stopReason)} hostApprovals=${JSON.stringify(first.hostRequests)}`);
    const chunks = first.events.filter((event) => event.event === "update" && event.data.kind === "agent_message_chunk");
    log.push(`turn 1 chunks=${chunks.length} text=${JSON.stringify(chunks.map((event) => event.data.text).join(""))} at=${JSON.stringify(chunks.map((event) => event.data.at))}`);
    log.push(`turn 1 tool updates=${JSON.stringify(first.events.filter((event) => event.event === "update" && String(event.data.kind).startsWith("tool_call")).map((event) => [event.data.kind, event.data.status, event.data.title]))}`);
    log.push(`engine streams chunk counts=${JSON.stringify(proxy.streams.map((stream) => stream.chunkTimes.length))}`);
    assert.equal(firstEnd.data.stopReason, "end_turn");
    assert.ok(first.events.some((event) => event.event === "approval" && event.data.decidedBy === "host"), "the real model's tool call needed the host's approval");
    assert.ok(existsSync(target), "the approved Write ran");
    const written = await readFile(target, "utf8");
    log.push(`codename.txt=${JSON.stringify(written)}`);
    assert.match(written, /HERON-1520/u);
    assert.match(chunks.map((event) => event.data.text).join(""), /HERON/u);

    // 2. Cancel a long answer while it streams.
    const cancelling = first.turn();
    await first.ok("prompt", { text: "Write a detailed 600-word essay about herons. Do not use any tools." });
    await waitFor(() => first.events.filter((event) => event.event === "update" && event.data.kind === "agent_message_chunk").length > chunks.length, 300_000, "the essay starts streaming");
    // Answers stream past the 256-character think-tag lookahead of local servers; wait for several
    // separate updates before cancelling.
    await waitFor(() => first.events.filter((event) => event.event === "update" && event.data.kind === "agent_message_chunk").length >= chunks.length + 3, 300_000, "several streamed essay updates");
    const essay = first.events.filter((event) => event.event === "update" && event.data.kind === "agent_message_chunk").slice(chunks.length);
    log.push(`turn 2 streamed updates before cancel=${essay.length} at=${JSON.stringify(essay.map((event) => event.data.at))}`);
    await first.ok("cancel");
    const cancelled = await cancelling;
    log.push(`turn 2 stop=${String(cancelled.data.stopReason)}`);
    assert.equal(cancelled.data.stopReason, "cancelled");
    await first.host.close();

    // 3. A new agent process resumes the stored session and continues with its context.
    const second = await start();
    const listed = (await second.ok("session.list")).sessions.map((entry: { sessionId: string }) => entry.sessionId);
    assert.ok(listed.includes(sessionId));
    await second.ok("session.resume", { sessionId });
    const history = second.events.filter((event) => event.event === "history");
    log.push(`resume history kinds=${JSON.stringify(history.map((event) => event.data.kind))}`);
    assert.ok(history.some((event) => event.data.kind === "user_message_chunk"));
    const resumed = second.turn();
    await second.ok("prompt", { text: "Without using any tools, what is the project codename you wrote earlier? Answer with the codename only." });
    const resumedEnd = await resumed;
    const answer = second.events.filter((event) => event.event === "update" && event.data.kind === "agent_message_chunk").map((event) => event.data.text).join("");
    log.push(`turn 3 stop=${String(resumedEnd.data.stopReason)} answer=${JSON.stringify(answer)}`);
    assert.match(answer, /HERON/u);
  } finally {
    console.log(`[1520 real model ${REAL_MODEL}]\n${log.join("\n")}`);
    for (const host of hosts) await host.close().catch(() => undefined);
    await real?.close();
    await rm(home, { recursive: true, force: true });
  }
});
