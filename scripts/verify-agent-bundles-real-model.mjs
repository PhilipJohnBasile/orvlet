// Real-model acceptance for shared agent definitions (row 1506, specs/shared-agent-bundles.md): the
// built `orvlet` CLI in three disposable HOMEs (owner/publisher A, readers B and C) sharing one
// catalog folder, against a real local GGUF served by llama-server on 127.0.0.1 behind a counting
// proxy. B and C install the same signed agent, bind their own ticket token, and run it; the ticket
// MCP fixture logs the SHA-256 of the token each run used.
//   node scripts/verify-agent-bundles-real-model.mjs --model <GGUF> --receipt <dir>
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MODEL_ID, cli, isolatedEnv, startCountingProxy, startLlama, stopAll, writeProvider } from "./rescope-real-model-harness.mjs";

const { values } = parseArgs({ options: { model: { type: "string" }, receipt: { type: "string" }, server: { type: "string", default: "llama-server" }, "context-window": { type: "string", default: "16384" } } });
if (!values.model || !values.receipt) throw new Error("--model <GGUF> and --receipt <dir> are required");
const FX = resolve(import.meta.dirname, "../tests/fixtures/rescope/agents");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const work = await mkdtemp(join(tmpdir(), "orvlet-agents-real-"));
const tokens = { A: "tok-ana-5Jx2Qp81", B: "tok-bea-4Hc81ZpR", C: "tok-cal-9Wd03KsN" };
const db = join(work, "tickets-db.json");
const logDir = join(work, "ticket-logs");
const catalog = join(work, "catalog");
await writeFile(db, JSON.stringify({
  [sha(tokens.A)]: { owner: "Ana", tickets: [{ id: "T-100", title: "Badge reader offline", priority: 1 }] },
  [sha(tokens.B)]: { owner: "Bea", tickets: [{ id: "T-201", title: "VPN drops every hour", priority: 3 }, { id: "T-202", title: "Laptop fan noise", priority: 1 }] },
  [sha(tokens.C)]: { owner: "Cal", tickets: [{ id: "T-301", title: "Invoice export fails", priority: 2 }] },
}));

const llama = await startLlama({ server: values.server, model: values.model, contextWindow: Number(values["context-window"]) });
const proxy = await startCountingProxy(llama.port);
const checks = [];
const log = [];
const check = (name, ok, detail) => checks.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) });
const homes = {};
for (const who of ["A", "B", "C"]) {
  const home = join(work, `home-${who}`);
  await mkdir(join(home, "lab"), { recursive: true });
  await writeProvider(home, proxy.port, Number(values["context-window"]));
  homes[who] = { home, env: isolatedEnv(home), lab: join(home, "lab") };
}
const run = async (who, ...args) => {
  const r = await cli(homes[who].env, homes[who].lab, args);
  log.push({ who, args: r.args.map((a) => (Object.values(tokens).some((t) => a.includes(t)) ? "TICKETS_TOKEN=<redacted>" : a)), code: r.code, wallMs: r.wallMs, stdout: r.stdout.slice(0, 4000), stderr: r.stderr.slice(0, 2000) });
  return r;
};
const calls = async () => (await readFile(join(logDir, "calls.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

try {
  const a = (await run("A", "agents", "identity", "--json")).json;
  check("A creates the catalog", (await run("A", "agents", "catalog", "init", catalog, "--title", "Support team")).code === 0);
  await mkdir(join(homes.A.home, ".orvlet", "agents"), { recursive: true });
  await copyFile(join(FX, "ticket-triage.md"), join(homes.A.home, ".orvlet", "agents", "ticket-triage.md"));
  check("A configures the ticket server with A's own token", (await run("A", "mcp", "add", "tickets", "--env", `TICKETS_TOKEN=${tokens.A}`, "--", process.execPath, join(FX, "tickets-mcp.mjs"), db, logDir)).code === 0);
  const bundle = join(homes.A.lab, "ticket-triage-1.0.0.orvletagent");
  check("A packs a signed bundle", (await run("A", "agents", "pack", "ticket-triage", "--version", "1.0.0", "--out", bundle)).code === 0);
  check("A publishes it", (await run("A", "agents", "publish", catalog, bundle)).code === 0);

  for (const [who, owner, mine, other] of [["B", "Bea", "T-201", "T-301"], ["C", "Cal", "T-301", "T-201"]]) {
    const installed = await run(who, "agents", "install", "--catalog", catalog, "ticket-triage", "--owner", a.fingerprint, "--json");
    check(`${who} installs from the catalog after pinning the owner`, installed.code === 0, installed.stderr.slice(0, 300));
    check(`${who} binds their own token`, (await run(who, "agents", "bind", "ticket-triage", "tickets", "--env", `TICKETS_TOKEN=${tokens[who]}`)).code === 0);
    const before = proxy.counter.chat;
    const answer = await run(who, "-p", "Which of my open tickets should I handle first? List them with their ids.", "--agent-profile", "custom:ticket-triage", "--model", MODEL_ID, "--mode", "yolo", "--cwd", homes[who].lab);
    const last = (await calls()).filter((c) => c.event === "call").at(-1);
    check(`${who}: the real model ran the agent`, answer.code === 0 && proxy.counter.chat > before, { code: answer.code, requests: proxy.counter.chat - before, stderr: answer.stderr.slice(-400) });
    check(`${who}: the MCP server received ${who}'s own credential`, last?.tokenSha256 === sha(tokens[who]) && last?.owner === owner, last);
    check(`${who}: the answer reports ${who}'s ticket and not the other reader's`, answer.stdout.includes(mine) && !answer.stdout.includes(other), { answer: answer.stdout.slice(0, 1500) });
  }

  let shared = "";
  for (const entry of await readdir(catalog, { recursive: true, withFileTypes: true })) if (entry.isFile()) shared += await readFile(join(entry.parentPath, entry.name), "utf8");
  shared += await readFile(bundle, "utf8");
  check("no credential value occurs in the catalog or the bundle", Object.values(tokens).every((t) => !shared.includes(t)));
  const requestBodies = proxy.counter.bodies.join("\n");
  check("no credential value was sent to the model", Object.values(tokens).every((t) => !requestBodies.includes(t)));
} catch (error) {
  check("run completed without an exception", false, String(error?.stack ?? error));
} finally {
  llama.stop();
  await proxy.close();
  stopAll();
}

const result = {
  scope: "Real local GGUF via llama-server on 127.0.0.1 behind a counting proxy; built orvlet CLI; three disposable HOMEs sharing one catalog folder.",
  model: values.model, server: llama.version, contextWindow: llama.props?.default_generation_settings?.n_ctx ?? null,
  proxyRequests: { chat: proxy.counter.chat, other: proxy.counter.other },
  pass: checks.every((c) => c.ok), checks, log, mcpCalls: await calls(),
};
await mkdir(values.receipt, { recursive: true });
await writeFile(join(values.receipt, "real-model-run.json"), `${JSON.stringify(result, null, 1)}\n`);
await rm(work, { recursive: true, force: true });
console.log(`${checks.filter((c) => c.ok).length}/${checks.length} checks passed`);
for (const c of checks.filter((x) => !x.ok)) console.log(`FAILED: ${c.name} ${JSON.stringify(c.detail ?? "").slice(0, 600)}`);
process.exit(result.pass ? 0 : 1);
