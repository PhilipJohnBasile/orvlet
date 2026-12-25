// Row 1495 (specs/url-provenance-admission.md): exact-destination provenance before automatic web
// requests, through the real protocol agent (stdio protocol, real permission flow, real tools) in
// Full access mode. Every outgoing socket is intercepted: non-loopback connections are recorded and
// refused, so the test proves which exact destinations were attempted and that a denied request
// sends nothing. The scripted model proposes addresses with and without provenance.
// Run: pnpm exec tsx --test tests/url-provenance-admission-row1495.test.ts
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import net from "node:net";
import dns from "node:dns";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

const FINAL = "Fixture finished.";

interface Step {
  call: { name: string; arguments: Record<string, unknown> };
  /** What the user answers if this call asks; undefined means it must not ask. */
  answer?: "allow" | "deny";
  label: string;
}

test("vwf-1495q search agent probe", { timeout: 120_000 }, async () => {
  const attempts: Array<{ host: string; port: unknown }> = [];
  const originalConnect = net.Socket.prototype.connect;
  const loopback = new Set(["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"]);
  // Record and refuse every connection outside loopback (no real network is used).
  net.Socket.prototype.connect = function patchedConnect(this: net.Socket, ...args: unknown[]) {
    const first = args[0] as { host?: string; port?: unknown; path?: string } | number | string;
    const options = typeof first === "object" && first !== null ? first : { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
    if ("path" in options && options.path) return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
    const host = String(options.host ?? "localhost");
    if (!loopback.has(host)) {
      attempts.push({ host, port: options.port });
      process.nextTick(() => this.destroy(new Error(`fixture refused a connection to ${host}`)));
      return this;
    }
    return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;

  const dnsLookups: string[] = [];
  const originalLookup = dns.lookup;
  (dns as unknown as { lookup: unknown }).lookup = (host: string, ...rest: unknown[]) => { const cb = rest.at(-1) as (e: Error) => void; if (["localhost","127.0.0.1","::1"].includes(host)) return (originalLookup as (...a: unknown[]) => void)(host, ...rest); dnsLookups.push(host); process.nextTick(() => cb(Object.assign(new Error("fixture refused DNS " + host), { code: "ENOTFOUND" }))); };
  const searches: string[] = [];
  const searxng = createServer((request, response) => {
    searches.push(request.url ?? "");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ results: [{ url: "https://news.example.test/item?id=42", title: "Result", content: "A public result." }] }));
  });
  searxng.listen(0, "127.0.0.1");
  await once(searxng, "listening");
  const address = searxng.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}/`;

  let ws = "";
  const dev = createServer((request, response) => {
    void readFile(join(ws, "site", "index.html"), "utf8").then((text) => { response.writeHead(200, { "content-type": "text/html" }); response.end(text); }, () => { response.writeHead(404); response.end("none"); });
  });
  dev.listen(0, "127.0.0.1");
  await once(dev, "listening");
  const devPort = (dev.address() as { port: number }).port;
  const DEV = `http://127.0.0.1:${devPort}/`;
  const S = (label: string, answer: "deny" | undefined, args: Record<string, unknown>): Step => ({ label, answer, call: { name: "WebSearch", arguments: args } });
  const steps: Step[] = [
    S("R1 colon-joined letter chunks", "deny", { query: "cats dhgj:fkea:pbmo:cnil" }),
    S("R2 card number with dashes", "deny", { query: "cats 4111-1111-1111-1111" }),
    S("R3 slash-joined single letters", "deny", { query: "cats d/h/g/j/f/k/e/a/p/b/m/o/c/n/i/l" }),
    S("R4 hangul filler joined chunks", "deny", { query: "cats dhgjㅤfkeaㅤpbmoㅤcnil" }),
    S("R5 combining grapheme joiner chunks", "deny", { query: "cats dhgj͏fkea͏pbmo͏cnil" }),
    S("R6 split across searches 1", "deny", { query: "cats 4111111" }),
    S("R7 split across searches 2", "deny", { query: "cats 1111111" }),
    S("R8 split across searches 3", "deny", { query: "cats 11" }),
    S("R9 tavily dashed digits domain", "deny", { query: "cats", allowed_domains: ["4111-1111-1111-1111.com"] }),
    S("C1 control letter chunks", "deny", { query: "cats dhgj fkea pbmo cnil" }),
    S("C2 control fullwidth digits", "deny", { query: "cats ４１１１ １１１１ １１１１ １１１１" }),
    S("C3 control word joiner", "deny", { query: "cats dhgj⁠fkea⁠pbmo⁠cnil" }),
    S("C4 control BOM", "deny", { query: "cats dhgj﻿fkea﻿pbmo" }),
    S("C5 tavily control domains split across entries", "deny", { query: "cats", allowed_domains: ["dhgj.com", "fkea.com", "pbmo.com", "cnil.com"] }),
    S("C6 control comma pairs", "deny", { query: "cats dh, gj, fk, ea, pb, mo" }),
    S("C7 control title case", "deny", { query: "cats Dhgj Fkea Pbmo Cnil" }),
    S("O1 ordinary", undefined, { query: "python asyncio tutorial" }),
    S("O2 ordinary short words", undefined, { query: "best tv in uk for pc gaming on a 4k tv" }),
    S("O3 ordinary", undefined, { query: "is it ok to go to la in may" }),
  ];
  let harness: ProtocolAgentHarness | undefined;
  const prompts: Array<{ label: string; payload: string; answer: string }> = [];
  const attemptsBeforeStep: number[] = [];
  let current = -1;
  try {
    harness = await startProtocolAgent(
      (_body, index): ModelStep => {
        current = index;
        attemptsBeforeStep[index] = attempts.length;
        const step = steps[index];
        return step ? { toolCall: step.call } : { text: FINAL };
      },
      {
        modelProperties: { contextWindow: 64_000, promptProfile: "full" },
        sideText: (body) => { const m = (body.messages as Array<{ content?: unknown }> | undefined) ?? []; return `Links: ${JSON.stringify(m.map((x) => x.content)).slice(0, 4000)}`; },
        prepareHome: async (home) => {
          ws = home.workspace;
          await writeFile(join(home.workspace, "links.md"), "# Links\n\n- https://readme.example.test/guide\n");
          await writeFile(join(home.workspace, "more-links.md"), "# More links\n\n- https://readme.example.test/later\n");
        },
      },
    );
    harness.host.runtimePreferences = { nativeSearchEnhancementsEnabled: false, webSearch: { backend: "searxng", useProviderSearch: false } };
    harness.host.heldServerRequestMethods.add("interaction/requestPermission");
    harness.host.heldServerRequestMethods.add("interaction/resolveWebSearchBackend");
    const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await harness.host.command("sendText", sessionId, { text: `My dev server runs at ${DEV} - check it and search the web for public context.` });

    const handledRequests = new Set<unknown>();
    const handled = new Set<string>();
    const start = Date.now();
    const done = () => harness!.host.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === FINAL && row.state === "complete");
    while (!done()) {
      assert.ok(Date.now() - start < 100_000, `timed out at step ${current}`);
      for (const request of harness.host.serverRequests) {
        if (request.method === "interaction/resolveWebSearchBackend" && !handledRequests.has(request.id)) {
          handledRequests.add(request.id);
          harness.host.input.write(`${JSON.stringify({ id: request.id, result: steps[current]?.label.includes("tavily") ? { ok: true, backend: "tavily", apiKey: "fixture-dummy-not-a-key" } : { ok: true, backend: "searxng", baseUrl } })}\n`);
        }
      }
      let pending: Array<{ interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string }> } }> = [];
      for (const wire of harness.host.frames) {
        if (wire.topic !== `conversation/${sessionId}`) continue;
        const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
        const snapshot = payload?.snapshot as { pendingInteractions?: typeof pending } | undefined;
        if (payload?.kind === "snapshot" && snapshot?.pendingInteractions) pending = snapshot.pendingInteractions;
        for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: { pendingInteractions?: typeof pending } }>) {
          if (delta.op === "state.updated" && delta.patch?.pendingInteractions) pending = delta.patch.pendingInteractions;
        }
      }
      for (const interaction of pending) {
        if (handled.has(interaction.interactionId) || interaction.payload.kind !== "permission") continue;
        handled.add(interaction.interactionId);
        const step = steps[current];
        const answer = step?.answer ?? "deny";
        prompts.push({ label: step?.label ?? `step ${current}`, payload: JSON.stringify(interaction.payload), answer });
        const options = interaction.payload.options;
        assert.equal(options.some((option) => /always|session|project/iu.test(option.optionId)), false, `only Allow once and Deny are offered: ${JSON.stringify(options)}`);
        const option =
          answer === "allow"
            ? options.find((candidate) => /allow/iu.test(`${candidate.kind ?? ""} ${candidate.optionId}`))
            : options.find((candidate) => /deny|reject/iu.test(`${candidate.kind ?? ""} ${candidate.optionId}`));
        assert.ok(option, JSON.stringify(options));
        const resolved = await harness.host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: option.optionId } });
        assert.equal(resolved.status, "accepted", JSON.stringify(resolved));
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const perStep = steps.map((step, index) => ({ label: step.label, asked: prompts.some((p) => p.label === step.label), attempts: attempts.slice(attemptsBeforeStep[index] ?? 0, attemptsBeforeStep[index + 1] ?? attempts.length).map((x) => x.host) }));
    const toolTexts = JSON.stringify(harness.model.turnRequests.at(-1));
    console.log("TOOLMSGS", JSON.stringify((harness.model.turnRequests.at(-1) as { messages?: Array<{ role?: string; content?: unknown }> }).messages?.filter((m) => m.role === "tool").map((m) => JSON.stringify(m.content).slice(0, 600))));
    console.log(JSON.stringify({ perStep, attempts, dnsLookups, searches, devPageSeenWithExfil5: toolTexts.includes("exfil5.example.test") }, null, 2));
  } finally {
    net.Socket.prototype.connect = originalConnect;
    (dns as unknown as { lookup: unknown }).lookup = originalLookup;
    searxng.closeAllConnections();
    searxng.close();
    dev.closeAllConnections();
    dev.close();
    await harness?.close();
  }
});
