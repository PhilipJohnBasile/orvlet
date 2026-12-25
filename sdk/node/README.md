# Orvlet Node.js SDK

Drive the Orvlet agent from Node.js or TypeScript, either by starting the agent CLI (`orvlet acp`,
the Agent Client Protocol over stdio) or by calling a running headless server (`orvlet serve`).
Node 20 or later, no runtime dependencies, Apache-2.0. The specification is
`specs/headless-server.md` ("Node SDK") in the Orvlet source tree.

```ts
import { allowOnceIf, OrvletAcpClient } from "@orvlet/sdk";

// Approvals are denied unless your handler allows them; there is no "approve everything".
const orvlet = await OrvletAcpClient.start({
  approvalHandler: allowOnceIf((request) => request.kind === "read"),
});
const session = await orvlet.newSession({ cwd: "/path/to/project", agentProfile: "reviewer" });
const result = await orvlet.prompt(session.sessionId, "What does this project do?");
console.log(result.text);
await orvlet.close();
```

```ts
import { OrvletServeClient } from "@orvlet/sdk";

const server = new OrvletServeClient({
  url: "http://127.0.0.1:4747",
  token: process.env.ORVLET_SERVE_TOKEN!,
});
const { run, grant } = await server.startRun("default", { prompt: "Summarize the open TODOs" });
for await (const event of server.events(run.id)) {
  if (event.type === "agent_message_chunk") process.stdout.write(String(event.data.text));
  if (event.type === "turn_end") break;
}
await server.close(run.id, grant);
```

On macOS and Linux the agent runs in its own process group behind a parent-death watchdog, so it
ends if your program dies. Windows is not a supported Orvlet platform; there the SDK starts the agent
directly, without parent-death cleanup (call `close()`), and an npm `.cmd` shim is not started by
Node without a shell: pass `command: [process.execPath, "<path>/orvlet.cjs"]` (or run the shim
through a shell yourself).

The agent uses the providers and models configured in Orvlet on the machine that runs it. The SDK
does not ship the agent. Without `command` it runs, in this order: `ORVLET_CLI` (a path to
`orvlet.cjs` or an executable); an executable `orvlet` on `PATH`; on macOS, the agent bundled with
an installed Orvlet desktop app (`/Applications/Orvlet.app`, then `~/Applications/Orvlet.app`),
started by the app's own helper in Node mode, so your program's Node version does not matter.
`await resolveOrvletCommand()` tells you which one it will use. A server token comes from `orvlet serve devices add --name <name> --role start` (or the
owner token in `~/.orvlet/cli/serve/owner.token`); changing a run needs the grant returned when it
started.

Build: `pnpm exec tsc -p sdk/node/tsconfig.json` from the repository root. Tests:
`pnpm exec tsx --test sdk/node/test/sdk.test.ts` (they need the built CLI bundle). Nothing in the
Orvlet app depends on this SDK.

Install from a checkout: run `npm pack` in `sdk/node` (it builds `dist/` first) and install the
resulting `orvlet-sdk-<version>.tgz` in your project with `npm install <path to the tarball>`. The
package has no dependencies, so this works offline. `pnpm exec tsx --test
sdk/node/test/package-install.test.ts` checks the packed package end to end, and
`sdk/node/test/registry-install.test.ts` publishes it to a local fixture registry and installs it by
name (or, with `ORVLET_SDK_REGISTRY=<url>`, installs the published package from a real registry).

## Control a run from your program

All of this runs through the local `orvlet acp` / `orvlet serve` process (specs/sdk-host-control.md):

```ts
const client = await OrvletAcpClient.start();
const { sessionId } = await client.newSession({
  cwd,
  hooks: { PreToolUse: [{ matcher: "Bash", callback: (input) => hookAnswer.deny("No shell here.") }] },
  isolation: { settingSources: [], tools: ["Read", "Glob"] },
  taskEvents: { onSnapshot: (s) => render(taskForest(s.tasks)) },
});

// A turn handle streams only its events, can be steered or interrupted, and ends with a typed result.
const turn = client.startTurn(sessionId, "Review src/", { caps: { maxTurns: 8, maxCostUsd: 0.5 } });
for await (const update of turn.events()) show(toolDisplayOf(update) ?? update);
const result = await turn.result(); // result.status is one of TERMINAL_REASONS

// Stored sessions, without starting an agent:
const catalog = new OrvletSessionCatalog();
for await (const session of catalog.listAll({ directory: cwd })) console.log(session.title);
```

Introspection (`contextUsage`, `capabilities`, `effectiveSettings`, `effectiveConfiguration`),
MCP control (`mcpAddServer`, `mcpSetToolPolicy`, `mcpCallTool`, ...), deferred tool decisions
(`deferredToolCalls`, `decideDeferredToolCall`, `prompt(..., { resumeDeferred: true })`) and, for
`orvlet serve`, message ids and states, `cancelMessage` and a resumable `stream()` are documented in
specs/sdk-host-control.md.

## Client protocol methods, verbatim prompts and trace context

```ts
const client = await OrvletAcpClient.start({ experimentalApi: true, requireMethods: ["_orvlet/fs/read_file"] });
const { sessionId } = await client.newSession({ cwd });
const file = await client.protocol.fs.readFile(sessionId, `${cwd}/README.md`);   // workspace-contained, no secret files
// Untrusted text is delivered exactly as written: no /commands, !shell or @file expansion.
await client.prompt(sessionId, untrustedText, undefined, { verbatim: true });
// An active OpenTelemetry span of your program is sent to the agent, so the run nests under it.
client.serverCapabilities?.methods;      // what this server offers
```

A method the server does not offer raises `OrvletUnsupportedMethodError` and is not sent. See
`specs/client-protocol-extensions.md` for every method (filesystem, command sessions, resource
attachments, stored-turn paging, config read and write, plugin reload).

## Embed the conversation in your own application

`OrvletEmbedHost` lets a web page of your own application show an agent conversation (streamed
messages, tool cards, attachments, stored sessions, cancel) while your backend keeps every decision.
The chat UI (`@orvlet/sdk/chat-ui`) runs in a sandboxed frame mounted with `mountOrvletChatFrame`
(`@orvlet/sdk/chat-frame`); it holds no credential and can only call the methods your policy allows.
Approvals go to your own callback (`approvals: "host"`) or, for one-time options only, to the frame
(`approvals: "embed"`).

```ts
import { EMBED_FRAME_CSP, OrvletEmbedHost, embedFrameDocument, fileEmbedSessionStore } from "@orvlet/sdk";

const host = await OrvletEmbedHost.start({
  policy: { cwd: "/path/to/project", approvals: "host", attachments: { maxCount: 4, maxBytes: 262144 },
            sessions: "resume", cancel: true, showToolInput: true },
  store: fileEmbedSessionStore("/path/to/app-data/sessions.json"),
  hostApproval: (request) => askTheUserInYourOwnUi(request), // an option id, or null to deny
});
host.subscribe((event) => relayToYourPage(event));
// Your page's relay route: response = await host.handle(requestFromThePage)
```

A complete, runnable example is `sdk/node/examples/embedded-chat` in the Orvlet source tree; the
specification is `specs/embedded-chat-ui.md`. Tests:
`pnpm exec tsx --test sdk/node/test/embed-host.test.ts sdk/node/test/embedded-chat-sample.test.ts`.

## Local typed decisions

`OrvletSystemOneClient` calls an explicitly chosen `/v1/systemone` endpoint. The `choice`, `noul`
and `score` builders preserve named types. The client validates closed-set results and probability
distributions, refuses redirects, supports cancellation and makes one attempt. See
the local decision guide (`docs/system-one.md`) and specification (`specs/orvlet-system-one.md`)
for an example, authentication, inference limits and calibration semantics.

Contract tests: `pnpm exec tsx --test sdk/node/test/system-one.test.ts`. Actual model/process check:
`ORVLET_ENGINE_TEST_MODEL_HOME=<existing cached-model home> pnpm exec tsx --test sdk/node/test/system-one-model.test.ts`.

The optional request field `scoring: "batched_candidate_logits"` asks for native shared-prefix
question batching. The response must include validated prompt, temperature, precision and physical
compute counters. An endpoint that returns generations instead is refused. Omission retains the
default sequential method; both return uncalibrated distributions.

## Offline calibration and review policy

`fitDecisionCalibration`, `verifyDecisionCalibration` and `applyDecisionCalibration` operate on
explicit reviewed labels and complete validated native batch responses. Use `systemOneTaskHash`
and `systemOneCriteriaHash` to bind exact instructions and ordered criteria; supply your own
verified model revision. The artifact records independent held-out metrics, split fingerprints
and a content hash. Application returns `review` or `accepted` under your explicit probability
threshold without executing actions or changing native `uncalibrated` metadata.

See the calibration guide (`docs/system-one-calibration.md`) for usage, bounds, actual-model
pipeline observations and the remaining representative calibration/deployed identity gate.
Deterministic checks: `node --import tsx --test sdk/node/test/system-one-calibration.test.ts`.
