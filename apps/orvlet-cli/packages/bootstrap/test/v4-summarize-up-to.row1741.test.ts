// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-summarize-up-to.row1741.test.ts
// "Summarize up to here" (specs/partial-compaction.md) through the real protocol agent (fake desktop
// Host) and a scripted OpenAI-compatible model on 127.0.0.1: three turns, then `compact` with `upTo`
// the second prompt. The summary covers only the first turn; later requests carry the summary and
// the second and third turns verbatim, also after a new agent process reloads the session.
import assert from "node:assert/strict";
import test from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "./acp-harness.ts";
import { FakeHost, startScriptedModel, type ModelStep } from "./v4-host-harness.ts";

type Body = Record<string, unknown>;
const text = (body: Body) => JSON.stringify(body.messages ?? []);
const isCompactRequest = (body: Body) => /Respond with TEXT ONLY/u.test(text(body));
const SUMMARY = "<summary>SUMMARYMARK: the user asked about FIRSTMARK and got answer one.</summary>";

test("summarize up to the second prompt keeps it and later turns verbatim, live and after a reload", { timeout: 180_000 }, async () => {
  const compactRequests: Body[] = [];
  const answers = new Map([
    ["FIRSTMARK", "Answer one."],
    ["SECONDMARK", "Answer two."],
    ["THIRDMARK", "Answer three."],
    ["FOURTHMARK", "Answer four."],
    ["FIFTHMARK", "Answer five."],
  ]);
  let slowNext = false;
  const respond = (body: Body): ModelStep => {
    if (isCompactRequest(body)) {
      compactRequests.push(body);
      return { text: SUMMARY };
    }
    const messages = (body.messages as Array<{ role: string; content: unknown }>) ?? [];
    const last = JSON.stringify(messages.filter((message) => message.role === "user").at(-1)?.content ?? "");
    for (const [mark, answer] of answers) if (last.includes(mark)) return { text: answer };
    if (last.includes("SLOWMARK") && slowNext) {
      slowNext = false;
      return { text: "Slow answer.", streamDelaysMs: [2_500] };
    }
    return { text: "Fixture reply." };
  };
  const model = await startScriptedModel(respond, {
    auxiliaryResponder: (body) => (isCompactRequest(body) ? (compactRequests.push(body), SUMMARY) : undefined),
  });
  const home = await createAcpHome(model.port);
  let host = new FakeHost();
  let agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
  try {
    const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    for (const [mark, answer] of [...answers].slice(0, 3)) {
      await host.command("sendText", sessionId, { text: `Question ${mark}` });
      await host.waitForAnswer(sessionId, answer, 30_000);
    }
    const userRows = () => host.rows(sessionId).filter((row) => row.kind === "userInput" && row.origin === "realUser");
    const targetOf = (row: Record<string, unknown>) => ({ rowId: row.rowId, entityId: row.entityId });
    assert.equal(userRows().length, 3);

    // The first prompt has nothing before it: no summary is requested.
    const first = await host.command("compact", sessionId, { upTo: targetOf(userRows()[0]!) });
    assert.equal(first.status, "accepted", JSON.stringify(first));
    await host.waitFor(() => host.control(sessionId)?.phase !== "running", 30_000, "the refused compaction to settle");
    await new Promise((done) => setTimeout(done, 500));
    assert.equal(compactRequests.length, 0, "nothing is summarized for the first prompt");

    // While a turn runs it is refused, not queued.
    slowNext = true;
    await host.command("sendText", sessionId, { text: "Question SLOWMARK" });
    await host.waitFor(() => host.control(sessionId)?.phase === "running", 10_000, "the slow turn to start");
    const busy = await host.command("compact", sessionId, { upTo: targetOf(userRows()[1]!) });
    assert.notEqual(busy.status, "accepted", JSON.stringify(busy));
    assert.equal(busy.reasonCode, "activeTurn");
    await host.waitForAnswer(sessionId, "Slow answer.", 30_000);
    assert.equal(compactRequests.length, 0);

    // Summarize up to the second prompt.
    const second = userRows()[1]!;
    const accepted = await host.command("compact", sessionId, { upTo: targetOf(second) });
    assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
    await host.waitFor(() => compactRequests.length > 0, 30_000, "the summary request");
    const compactMarker = () =>
      host.rows(sessionId).findLast((row) => row.kind === "timelineMarker" && (row.marker as { type?: string })?.type === "compact") as
        | { marker: { status: string; tokensBefore?: number; tokensAfter?: number } }
        | undefined;
    await host.waitFor(() => Boolean(compactMarker() && compactMarker()!.marker.status !== "running"), 30_000, "the compaction to finish");
    const summaryInput = text(compactRequests[0]!);
    assert.match(summaryInput, /FIRSTMARK/u);
    assert.match(summaryInput, /Answer one\./u);
    assert.doesNotMatch(summaryInput, /SECONDMARK|THIRDMARK|Answer two|Answer three|SLOWMARK/u, "only the turn before the chosen prompt is summarized");

    // The divider reports the context saved.
    const marker = compactMarker();
    assert.equal(marker?.marker.status, "success", JSON.stringify(marker));
    assert.equal(typeof marker?.marker.tokensBefore, "number");
    assert.equal(typeof marker?.marker.tokensAfter, "number");

    // The next turn: summary, then the second, third and slow turns verbatim; the first turn is gone.
    const before = model.turnRequests.length;
    await host.command("sendText", sessionId, { text: "Question FOURTHMARK" });
    await host.waitForAnswer(sessionId, "Answer four.", 30_000);
    const live = text(model.turnRequests.slice(before).find((body) => /FOURTHMARK/u.test(text(body)))!);
    assert.match(live, /SUMMARYMARK/u);
    for (const kept of ["SECONDMARK", "Answer two.", "THIRDMARK", "Answer three.", "SLOWMARK", "Slow answer.", "FOURTHMARK"]) {
      assert.ok(live.includes(kept), `kept verbatim: ${kept}`);
    }
    assert.doesNotMatch(live, /Question FIRSTMARK|Answer one\./u, "the first turn is replaced by the summary");
    assert.ok(live.indexOf("SUMMARYMARK") < live.indexOf("SECONDMARK"), "the summary comes before the kept turns");
    assert.ok(live.indexOf("SECONDMARK") < live.indexOf("THIRDMARK"));

    // A new agent process on the same storage rebuilds the same history from the stored boundary
    // (its preserved segment starts at the chosen prompt).
    host.input.end();
    await agent.catch(() => undefined);
    host = new FakeHost();
    agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
    await host.subscribe(sessionId);
    const reloadStart = model.turnRequests.length;
    await host.command("sendText", sessionId, { text: "Question FIFTHMARK" });
    await host.waitForAnswer(sessionId, "Answer five.", 30_000);
    const reloaded = text(model.turnRequests.slice(reloadStart).find((body) => /FIFTHMARK/u.test(text(body)))!);
    for (const kept of ["SUMMARYMARK", "SECONDMARK", "Answer two.", "THIRDMARK", "Answer three.", "FOURTHMARK", "Answer four."]) {
      assert.ok(reloaded.includes(kept), `kept after the reload: ${kept}`);
    }
    assert.doesNotMatch(reloaded, /Question FIRSTMARK|Answer one\./u);
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
    await model.close();
    await home.cleanup();
  }
});
