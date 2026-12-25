// Opt-in additions of tests/fixtures/project-briefing-real-app.mjs (row 1202): a remote Host in a
// Colima container with its own sshd, a real local model for the summary, and a live read-only
// `gh pr diff`. Everything listens on 127.0.0.1 of this Mac only; the container reaches the model
// through Colima's host address. Nothing here reads ~/.ssh, ~/.orvlet or the user's gh login.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { connectRemoteWorkspace } from "./remote-workspace-acceptance-helpers.mjs";

const exec = promisify(execFile);
const DOCKER_HOST = process.env.ORVLET_TEST_DOCKER_HOST ?? `unix://${join(homedir(), ".colima", "default", "docker.sock")}`;
const docker = (args) => exec("docker", args, { env: { ...process.env, DOCKER_HOST }, maxBuffer: 4 << 20 });
const REMOTE_MODEL_ID = "qwen3-4b-instruct";
const BRIEFING_INSTRUCTION = "You write a short briefing for a developer";
/** Resolved only inside the container (its /etc/hosts), to Colima's host address. */
const MODEL_HOST_NAME = "orvlet-briefing-model.local";

async function freePort() {
  const server = createNetServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

/** A Linux container with sshd published on 127.0.0.1 only, user `dev` with a key, and a Git repository. */
export async function startBriefingContainer(base) {
  const image = process.env.ORVLET_BRIEFING_CONTAINER_IMAGE;
  assert.ok(image, "set ORVLET_BRIEFING_CONTAINER_IMAGE to a local image with openssh-server and git");
  const dir = join(base, "container");
  await mkdir(dir, { recursive: true });
  for (const name of ["host_ed25519", "client_ed25519"]) await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, name)]);
  await writeFile(join(dir, "setup.sh"), [
    "set -e",
    "id dev >/dev/null 2>&1 || useradd -m -s /bin/bash dev",
    // Not locked (sshd refuses a locked account without PAM) and without a password.
    "usermod -p '*' dev",
    "mkdir -p /home/dev/.ssh && cp /fixture/client_ed25519.pub /home/dev/.ssh/authorized_keys",
    "chown -R dev:dev /home/dev/.ssh && chmod 700 /home/dev/.ssh && chmod 600 /home/dev/.ssh/authorized_keys",
    "cp /fixture/host_ed25519 /etc/ssh/briefing_host_ed25519 && chmod 600 /etc/ssh/briefing_host_ed25519",
    "su - dev -c 'set -e; mkdir -p billing/src billing/docs billing/row1053-directory-proof; cd billing; git init -q -b main;" +
      " git config user.email remy@example.test; git config user.name Remy;" +
      " echo \"export const total = (a: number[]) => a.reduce((s, x) => s + x, 0);\" > src/billing.ts; echo \"# Billing\" > docs/billing.md;" +
      " git add .; git commit -qm \"Add billing totals\";" +
      " echo \"export const total = (a: number[]) => a.reduce((s, x) => s + x, 0) * 1.2;\" > src/billing.ts; git commit -qam \"Apply remote VAT to billing totals\";" +
      " printf \"# Billing\\n\\nTotals now include VAT.\\n\" > docs/billing.md; git commit -qam \"Document remote VAT totals\"'",
    // Evidence of which Host ran Git: every git call in the container is recorded (user, folder, arguments).
    "mv /usr/bin/git /usr/bin/git.real && printf '#!/bin/sh\\necho \"$(id -un) $(pwd) $*\" >> /tmp/git-calls.log\\nexec /usr/bin/git.real \"$@\"\\n' > /usr/bin/git && chmod 755 /usr/bin/git && touch /tmp/git-calls.log && chmod 666 /tmp/git-calls.log",
    `echo "$(getent hosts host.lima.internal | awk '{print $1}') ${MODEL_HOST_NAME}" >> /etc/hosts`,
    "mkdir -p /run/sshd",
    // A configuration of its own: the image's sshd_config.d may restrict users.
    "printf 'Port 22\\nHostKey /etc/ssh/briefing_host_ed25519\\nPubkeyAuthentication yes\\nPasswordAuthentication no\\n" +
      "KbdInteractiveAuthentication no\\nUsePAM no\\nAllowUsers dev\\nLogLevel VERBOSE\\nSubsystem sftp /usr/lib/openssh/sftp-server\\n' > /etc/ssh/briefing_sshd_config",
    "exec /usr/sbin/sshd -D -e -f /etc/ssh/briefing_sshd_config",
    "",
  ].join("\n"));
  const port = await freePort();
  const name = `orvlet-briefing-${process.pid}`;
  // Files are copied in (Colima shares only the home folder, and this fixture's files live in a
  // temporary folder); the published port is bound to 127.0.0.1 only.
  await docker(["create", "--name", name, "-p", `127.0.0.1:${port}:22`, image, "/bin/sh", "/fixture/setup.sh"]);
  const logs = async () => {
    const { stdout, stderr } = await docker(["logs", name]).catch((error) => ({ stdout: "", stderr: String(error) }));
    return stdout + stderr;
  };
  try {
    await docker(["cp", dir, `${name}:/fixture`]);
    await docker(["start", name]);
    const deadline = Date.now() + 60_000;
    while (!(await logs()).includes("Server listening")) {
      assert.ok(Date.now() < deadline, `container sshd did not start: ${(await logs()).slice(-1500)}`);
      await delay(500);
    }
  } catch (error) {
    await docker(["rm", "-f", name]).catch(() => {});
    throw error;
  }
  const fingerprint = (await exec("ssh-keygen", ["-l", "-E", "sha256", "-f", join(dir, "host_ed25519.pub")])).stdout.trim().split(/\s+/u)[1];
  return {
    image,
    name,
    port,
    username: "dev",
    clientKey: join(dir, "client_ed25519"),
    workspace: "/home/dev/billing",
    fingerprint,
    logs,
    async processes() {
      return (await docker(["exec", name, "ps", "-eo", "user,args"]).catch(() => ({ stdout: "" }))).stdout;
    },
    /** PATH and working folder of the remote Host processes (diagnostics). */
    async hostEnvironment() {
      const script = "for p in $(ps -eo pid,args | grep -E 'orvlet-server.cjs|orvlet.cjs' | grep -v grep | awk '{print $1}'); do echo pid=$p $(tr '\\0' ' ' < /proc/$p/cmdline | cut -c1-200); tr '\\0' '\\n' < /proc/$p/environ | grep -E '^(PATH|HOME)='; done";
      return (await docker(["exec", "-u", "dev", name, "sh", "-c", script]).catch((error) => ({ stdout: String(error) }))).stdout;
    },
    async stop() {
      await writeFile(join(dir, "sshd.log"), await logs()).catch(() => {});
      // Keep the remote Host's own logs with the receipt (not its deployed assets).
      await docker(["cp", `${name}:/home/dev/.orvlet`, join(dir, "remote-orvlet")]).catch(() => {});
      await exec("find", [join(dir, "remote-orvlet", "server"), "-type", "f", "!", "-name", "*.log*", "!", "-name", "*.jsonl", "-delete"]).catch(() => {});
      await docker(["rm", "-f", name]).catch(() => {});
    },
  };
}

/** llama-server on 127.0.0.1 behind a recording relay (also 127.0.0.1). */
export async function startRecordedLlama(gguf) {
  const llamaPort = await freePort();
  const child = spawn("llama-server", ["-m", gguf, "--host", "127.0.0.1", "--port", String(llamaPort), "-c", "16384", "-ngl", "99", "--jinja"], { stdio: "ignore" });
  const deadline = Date.now() + 240_000;
  for (;;) {
    assert.ok(child.exitCode === null, `llama-server exited with ${child.exitCode}`);
    assert.ok(Date.now() < deadline, "llama-server did not become healthy");
    if (await fetch(`http://127.0.0.1:${llamaPort}/health`).then((response) => response.ok, () => false)) break;
    await delay(500);
  }
  const requests = [];
  const allRequests = [];
  const relay = createHttpServer((request, response) => {
    void (async () => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString("utf8");
      allRequests.push({ method: request.method, url: String(request.url).slice(0, 200), from: request.socket.remoteAddress });
      if (String(request.url).includes("/chat/completions")) {
        const body = JSON.parse(raw || "{}");
        requests.push({ offersTools: Array.isArray(body.tools) && body.tools.length > 0, text: JSON.stringify(body.messages ?? []), model: body.model, from: request.socket.remoteAddress });
      }
      const upstream = await fetch(`http://127.0.0.1:${llamaPort}${request.url}`, {
        method: request.method,
        headers: { "content-type": "application/json" },
        ...(request.method === "GET" || request.method === "HEAD" ? {} : { body: raw }),
        signal: AbortSignal.timeout(600_000),
      });
      response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      if (upstream.body) for await (const chunk of upstream.body) response.write(chunk);
      response.end();
    })().catch((error) => {
      response.writeHead(502);
      response.end(String(error));
    });
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  return {
    port: relay.address().port,
    gguf,
    requests,
    allRequests,
    async stop() {
      relay.closeAllConnections();
      relay.close();
      child.kill("SIGTERM");
    },
  };
}

/** Adds the real model as a provider the desktop copies to the remote Host (it is not on loopback). */
export async function addLimaProvider(fixture, port) {
  const path = join(fixture.home, ".orvlet", "v2", "provider_config.json");
  const data = JSON.parse(await readFile(path, "utf8"));
  data.config.providerConfigRules.providerRules.push({
    providerId: "lima-local",
    templateId: "local-openai-compatible",
    providerName: "Local model through Colima",
    enabled: true,
    config: {
      group: "standard-personal",
      access: { type: "api-key" },
      // A local-network name (keyless, like any local runtime) that only the container resolves, to
      // Colima's host address; "host.lima.internal" is not a local-network name, so the app rightly
      // required an API key for it and left the provider out of the model list.
      api: { type: "openai-chat-completions", baseUrl: `http://${MODEL_HOST_NAME}:${port}/v1` },
      personalModelIds: [REMOTE_MODEL_ID],
    },
  });
  await writeFile(path, JSON.stringify(data));
}

export async function runRemoteBriefing({ page, s, container, llama, output }) {
  await page.keyboard.press("Escape");
  const identity = await connectRemoteWorkspace(page, container, s.home, output);
  // The remote session finishes connecting after the dialog closes; until then the workspace has no
  // remote session and Catch me up would be asked of the wrong Host. Reopen until the remote answers.
  const dialog = page.getByTestId("project-briefing-dialog");
  const attempts = [];
  for (let attempt = 1; attempt <= 8; attempt++) {
    await delay(attempt === 1 ? 3000 : 10_000);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Meta+K");
    await delay(400);
    await page.keyboard.type("Catch me up");
    await delay(400);
    await page.keyboard.press("Enter");
    await dialog.waitFor();
    await dialog.getByText(/Apply remote VAT to billing totals|not a Git repository|Git was not found/u).first().waitFor({ timeout: 120_000 });
    const text = await dialog.innerText();
    const remote = text.includes("Apply remote VAT to billing totals");
    attempts.push({ attempt, remote, models: await dialog.getByLabel("Model").evaluate((select) => [...select.options].map((option) => option.textContent)) });
    await writeFile(join(output, "remote-attempts.json"), JSON.stringify(attempts, null, 1)).catch(() => {});
    if (remote) break;
    await page.screenshot({ path: join(output, `remote-attempt-${attempt}.png`) });
    await dialog.getByRole("button", { name: "Done" }).click().catch(() => page.keyboard.press("Escape"));
  }
  const hostEnvironment = await container.hostEnvironment();
  await writeFile(join(output, "remote-host-environment.txt"), hostEnvironment).catch(() => {});
  const facts = await dialog.innerText();
  const gitCalls = (await docker(["exec", container.name, "cat", "/tmp/git-calls.log"]).catch(() => ({ stdout: "" }))).stdout;
  await writeFile(join(output, "remote-git-calls.txt"), gitCalls).catch(() => {});
  assert.ok(/^dev \/home\/dev\/billing --no-pager rev-parse --is-inside-work-tree$/mu.test(gitCalls), "the remote Host ran the read-trust Git in the container's repository");
  assert.ok(facts.includes("Watched pull requests are available for local projects."), "the remote Host (which has no local PR watches) answered");
  for (const expected of ["Document remote VAT totals", "src/billing.ts", "docs/billing.md"]) assert.ok(facts.includes(expected), `remote facts include ${expected}`);
  assert.ok(!facts.includes("Lowercase parser output"), "the remote briefing is built from the container's repository, not the local one");
  await page.screenshot({ path: join(output, "remote-facts.png"), fullPage: true });
  const result = { attempts, gitCalls: gitCalls.split("\n").filter(Boolean).slice(0, 20), identity: identity.workspaceIdentity, factsExcerpt: facts.slice(0, 2000), remoteProcesses: (await container.processes()).split("\n").filter((line) => /orvlet/u.test(line)).slice(0, 10) };
  assert.ok(result.remoteProcesses.some((line) => line.includes("orvlet-server")), "the remote Host runs in the container");
  if (!llama) return result;
  // The remote Host's model list arrives on its own schedule after the provider copy.
  let option = null;
  const modelDeadline = Date.now() + 120_000;
  while (!option && Date.now() < modelDeadline) {
    option = await dialog.getByLabel("Model").evaluate((select, id) => {
      const match = [...select.options].find((entry) => entry.textContent?.includes(id) || entry.value.includes(id));
      return match ? match.value : null;
    }, REMOTE_MODEL_ID);
    if (!option) await delay(2000);
  }
  if (!option) {
    result.modelDiagnostics = {
      options: await dialog.getByLabel("Model").evaluate((select) => [...select.options].map((entry) => `${entry.value}=${entry.textContent}`)),
      relayRequests: llama.allRequests.slice(0, 20),
    };
    await writeFile(join(output, "remote-model-diagnostics.json"), JSON.stringify(result.modelDiagnostics, null, 1)).catch(() => {});
  }
  assert.ok(option, "the remote Host offers the real model");
  await dialog.getByLabel("Model").selectOption(option);
  const before = llama.requests.length;
  const started = Date.now();
  await page.getByTestId("project-briefing-summarize").click();
  const summary = page.getByTestId("project-briefing-summary");
  await summary.waitFor({ timeout: 600_000 });
  const summaryText = await summary.innerText();
  const request = llama.requests.slice(before).find((entry) => entry.text.includes(BRIEFING_INSTRUCTION));
  assert.ok(request, "one summary request reached the real model");
  assert.ok(!request.offersTools, "the summary request offers no tools");
  assert.match(request.text, /untrusted project content/u);
  assert.match(request.text, /Apply remote VAT to billing totals/u, "the remote facts are what was summarized");
  assert.ok(summaryText.replace(/Summary by.*\n?/u, "").trim().length > 20, "the real model wrote a summary");
  await page.screenshot({ path: join(output, "remote-summary.png"), fullPage: true });
  return { ...result, summary: summaryText.slice(0, 2000), summaryMs: Date.now() - started, model: request.model, requestFrom: request.from, gguf: llama.gguf };
}

/** A live, read-only `gh pr diff` of a public pull request; skipped when gh is not signed in. */
export async function liveGhPrDiff(spec, base) {
  const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/u.exec(spec);
  assert.ok(match, "ORVLET_BRIEFING_LIVE_GH_PR is <owner/repo>#<number>");
  // An empty gh configuration: only a GH_TOKEN the owner passes explicitly signs gh in, never the
  // user's stored login.
  const config = join(base, "gh-live-config");
  await mkdir(config, { recursive: true });
  const env = { ...process.env, GH_CONFIG_DIR: config };
  const status = await exec("gh", ["auth", "status"], { env }).then(() => "signed in", (error) => String(error.stderr || error.stdout || error.message).trim().slice(0, 300));
  if (status !== "signed in") return { ran: false, reason: `gh is not signed in (${status})` };
  const { stdout } = await exec("gh", ["pr", "diff", match[2], "-R", match[1]], { env, maxBuffer: 16 << 20 });
  return { ran: true, repo: match[1], number: Number(match[2]), bytes: Buffer.byteLength(stdout), files: (stdout.match(/^diff --git /gmu) ?? []).length };
}
