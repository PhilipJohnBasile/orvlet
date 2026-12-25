// Opt-in real-model acceptance for row 1595 (specs/predictive-router-and-harness-rows1594-1596.md,
// "Catalog binding", "Runtime receipt loading" and "Outcome-history prediction"). NOT part of the
// default suite: it needs a local Ollama endpoint the operator started and real qualification
// receipts from scripts/qualify-local-models-row1594.ts --lanes ollama.
//
// The real agent runs over stdio in an isolated temp home. The user's configuration is the
// Personal provider-config file with one `ollama` provider (the built-in template) listing the
// operator-named local models, and the predictive setting turned on with no inline registry: every
// registry entry comes from the copied runtime receipt, loaded and freshness-checked against the
// real Ollama store, and bound to the catalog refs. A logging proxy between the agent and Ollama
// records which model each request named, so the receipt shows what actually ran.
//
// Run: ORVLET_REAL_OLLAMA=http://127.0.0.1:11541 pnpm exec tsx \
//        apps/orvlet-cli/packages/bootstrap/test/real-ollama-predictive-routing.row1595.ts \
//        --receipt docs/parity-workstreams/receipts/predictive-qualification-row1594-<date>-ollama.json \
//        --models a:latest,b:latest --task-model a:latest --out <result.json>
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { SqliteSessionStore } from "../../adapters/src/storage/session-store.ts";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "./acp-harness.ts";
import { FakeHost } from "./v4-host-harness.ts";

const { values } = parseArgs({
  options: {
    receipt: { type: "string" },
    models: { type: "string" },
    "task-model": { type: "string" },
    strategy: { type: "string", default: "balanced" },
    prompt: { type: "string", default: "Write a TypeScript function named reverseWords that reverses the order of words in a sentence. Reply with the code only." },
    sessions: { type: "string", default: "2" },
    out: { type: "string" },
  },
});
const upstream = process.env.ORVLET_REAL_OLLAMA?.replace(/\/+$/u, "");
if (!upstream) throw new Error("Set ORVLET_REAL_OLLAMA to the operator's local Ollama endpoint; this fixture never assumes one.");
if (!values.receipt || !values.models || !values["task-model"]) throw new Error("--receipt, --models and --task-model are required");
const models = values.models.split(",").map((model) => model.trim()).filter(Boolean);
const taskModel = values["task-model"];

// Logging proxy: forwards every request unchanged and records the model each one named.
const requestedModels: string[] = [];
const upstreamUrl = new URL(upstream);
const proxy = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    try {
      const parsed = JSON.parse(body.toString("utf8")) as { model?: unknown };
      if (typeof parsed.model === "string" && req.url?.includes("/chat/completions")) requestedModels.push(parsed.model);
    } catch {
      // Not JSON (for example a GET); forwarded as is.
    }
    const forward = httpRequest(
      { hostname: upstreamUrl.hostname, port: upstreamUrl.port, path: req.url, method: req.method, headers: { ...req.headers, host: upstreamUrl.host } },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    forward.on("error", (error) => {
      res.writeHead(502);
      res.end(String(error));
    });
    forward.end(body);
  });
});
await new Promise<void>((resolveListen) => proxy.listen(0, "127.0.0.1", resolveListen));
const proxyPort = (proxy.address() as { port: number }).port;

const home = await createAcpHome(proxyPort);
const personalPath = home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!;
await writeFile(
  personalPath,
  JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: "ollama",
            templateId: "ollama",
            providerName: "Ollama",
            enabled: true,
            config: {
              group: "standard-personal",
              access: { type: "api-key" },
              api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${proxyPort}/v1` },
              personalModelIds: models,
            },
          },
        ],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: "ollama", modelId: taskModel },
      predictiveRouting: { enabled: true, strategy: values.strategy, localOnly: true },
    },
  }),
);
const qualificationDir = join(home.home, ".orvlet", "qualification");
await mkdir(qualificationDir, { recursive: true });
await copyFile(values.receipt, join(qualificationDir, "predictive-qualification-row1594-real.json"));

const host = new FakeHost();
const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "real-ollama-row1595" });

type RoutedMarker = { type?: string; rule?: string; toModel?: string; explanation?: string[] };
function routedMarkers(sessionId: string): RoutedMarker[] {
  const markers: RoutedMarker[] = [];
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; row?: { kind?: string; marker?: RoutedMarker } }>) {
      if (delta.op === "row.appended" && delta.row?.kind === "timelineMarker" && delta.row.marker?.type === "modelRouted") markers.push(delta.row.marker);
    }
  }
  return markers;
}
const routedRules = (sessionId: string): string[] => routedMarkers(sessionId).map((marker) => String(marker.rule));

const sessions: Record<string, unknown>[] = [];
try {
  for (let index = 0; index < Number(values.sessions); index++) {
    const ack = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
    if (ack.status !== "accepted") throw new Error(`createSession refused: ${JSON.stringify(ack)}`);
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    const before = requestedModels.length;
    const started = Date.now();
    const sent = await host.command("sendText", sessionId, { text: values.prompt });
    if (sent.status !== "accepted") throw new Error(`sendText refused: ${JSON.stringify(sent)}`);
    await host.waitFor(() => requestedModels.length > before, 120_000, "the first model request");
    await host.waitFor(
      () =>
        host.rows(sessionId).some((row) => row.kind === "assistantText" && row.state === "complete") &&
        host.control(sessionId)?.phase !== "running",
      600_000,
      "the real model's answer",
    );
    const answer = host.rows(sessionId).filter((row) => row.kind === "assistantText").map((row) => String(row.text ?? "")).join("");
    sessions.push({
      sessionId,
      requestedModels: requestedModels.slice(before),
      routedRules: routedRules(sessionId),
      // The timeline marker's display copy of the receipt, as the desktop shows it under "Why this model".
      timelineMarkers: routedMarkers(sessionId).map(({ rule, toModel, explanation }) => ({ rule, toModel, explanation: explanation ?? null })),
      wallMs: Date.now() - started,
      answerChars: answer.length,
    });
    console.log(`session ${index + 1}: models=${requestedModels.slice(before).join(",")} rules=${routedRules(sessionId).join(",") || "none"}`);
  }
} finally {
  host.input.end();
  await agent.catch(() => undefined);
  await new Promise<void>((resolveClose) => proxy.close(() => resolveClose()));
}

const receipts: unknown[] = [];
const store = await SqliteSessionStore.openStartup({ dbPath: home.env.ORVLET_SESSION_DB_PATH! });
try {
  for (const session of sessions) {
    const entries = await store.sessionEntries({ sessionID: session.sessionId as never, type: "runtime/predictive_routing" });
    receipts.push(...entries.map((entry) => (entry.data as { receipt: unknown }).receipt));
  }
} finally {
  store.close();
}
const personal = JSON.parse(await readFile(personalPath, "utf8")) as { config?: { predictiveOutcomeHistory?: unknown } };
const result = {
  kind: "predictive-routing-real-ollama",
  date: new Date().toISOString().slice(0, 10),
  upstreamEndpoint: upstream,
  provider: { providerId: "ollama", templateId: "ollama", models, taskModel },
  setting: { enabled: true, strategy: values.strategy, localOnly: true, inlineRegistry: "none (receipt entries only)" },
  qualificationReceipt: values.receipt,
  promptSha256: (await import("node:crypto")).createHash("sha256").update(values.prompt!).digest("hex"),
  sessions,
  storedDecisionReceipts: receipts,
  outcomeHistory: personal.config?.predictiveOutcomeHistory ?? null,
};
if (values.out) await writeFile(values.out, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({ sessions, outcomeHistory: result.outcomeHistory }, null, 2));
await home.cleanup();
