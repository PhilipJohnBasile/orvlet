// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-pull-request-links.row1864.test.ts
// (loads the built @orvlet/core: build it first after changes).
// specs/session-pull-request-links.md (ledger row 1864): a real app with a real SQLite session store, a scripted
// loopback model and a fake `gh` on PATH. The agent creates a pull request with `gh pr create`; the session is
// linked to it, and a pasted address, owner/repo#N or number finds that session, in the store and through the
// CLI's `--resume` resolution and the resume picker's keywords.
import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { parsePullRequestReference } from "@orvlet/shared/pull-request-reference";
import { resolveResumeSession } from "../../cli/src/resume.ts";
import { buildSessionSelection } from "../../cli/src/command-center/selections.ts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { listSessionsForTui } from "../../cli/src/tui-command-data.ts";
import { findSessionsForPullRequest, listOrvletSessions, listSessionPullRequestLinks } from "../src/sessions.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let previousPath: string | undefined;
const URL = "https://github.com/acme/widgets/pull/42";
let GH = "gh";

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  // A fake GitHub CLI: `gh pr create` prints the new pull request's address, as the real one does.
  const bin = join(home.home, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "gh"), `#!/bin/sh\nif [ "$1" = pr ] && [ "$2" = create ]; then echo "Creating pull request for topic into main in acme/widgets"; echo; echo ${URL}; exit 0; fi\nif [ "$1" = pr ] && [ "$2" = view ]; then echo "title: view only"; echo ${URL}; exit 0; fi\nexit 1\n`);
  await chmod(join(bin, "gh"), 0o755);
  // By absolute path: the agent's shell start-up may rebuild PATH.
  GH = join(bin, "gh");
  previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${process.env.PATH}`;
});

after(async () => {
  process.env.PATH = previousPath;
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

async function runSession(command: string, text: string) {
  const app = await createOrvletApp({
    env: { ...home.env, PATH: process.env.PATH },
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    // A session with nobody to ask never has Full access, so these runs need an approver.
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "yolo" } as never,
  });
  try {
    model.script.push({ toolCall: { id: `call_${Math.random()}`, name: "Bash", arguments: { command, description: "Pull request" } } }, { text: ["Done."] });
    await app.submitPrompt({ text });
    return app.sessionId as string;
  } finally {
    await app.close();
  }
}

test("a session that runs gh pr create is linked to the pull request; viewing one links nothing", async () => {
  const viewer = await runSession(`${GH} pr view 42`, "look at the pull request");
  assert.equal((await listSessionPullRequestLinks({ sessionIds: [viewer as never], sessionStore: store })).size, 0);

  const creator = await runSession(`${GH} pr create --title Fix --body Done`, "open a pull request");
  const links = await listSessionPullRequestLinks({ sessionIds: [creator as never, viewer as never], sessionStore: store });
  assert.deepEqual([...links.keys()], [creator]);
  assert.deepEqual(links.get(creator)?.[0], { host: "github.com", owner: "acme", repo: "widgets", number: 42, url: URL });

  for (const pasted of [URL, "acme/widgets#42", "#42", "42", "https://github.com/acme/widgets/pull/42/files"]) {
    const matches = await findSessionsForPullRequest({ reference: parsePullRequestReference(pasted)!, directory: home.workspace, sessionStore: store });
    assert.deepEqual(matches.map((match) => match.session.id), [creator], pasted);
  }
  assert.deepEqual(await findSessionsForPullRequest({ reference: parsePullRequestReference("#43")!, sessionStore: store }), []);
  assert.deepEqual(await findSessionsForPullRequest({ reference: parsePullRequestReference("other/repo#42")!, sessionStore: store }), []);
});

test("--resume with a pull request reference resolves the session that created it; unknown ones are refused", async () => {
  const creator = (await findSessionsForPullRequest({ reference: parsePullRequestReference(URL)!, sessionStore: store }))[0]!.session.id;
  const deps = {
    refreshResumeSession: async () => undefined,
    findPullRequestSessions: (options: Parameters<typeof findSessionsForPullRequest>[0]) => findSessionsForPullRequest({ ...options, sessionStore: store }),
  } as never;
  for (const pasted of [URL, "acme/widgets#42", "#42", "42"]) {
    assert.equal(await resolveResumeSession({ continueSession: false, resumeSessionId: pasted }, home.workspace, home.env as never, deps), creator, pasted);
  }
  await assert.rejects(
    resolveResumeSession({ continueSession: false, resumeSessionId: "https://github.com/acme/widgets/pull/99" }, home.workspace, home.env as never, deps),
    /No session is linked to pull request https:\/\/github\.com\/acme\/widgets\/pull\/99/u,
  );
  // A session id is passed through unchanged.
  assert.equal(await resolveResumeSession({ continueSession: false, resumeSessionId: "sess_plain" }, home.workspace, home.env as never, deps), "sess_plain");
});

test("the resume picker lists the pull request and its keywords find the session by address, owner/repo#N or number", async () => {
  const creator = (await findSessionsForPullRequest({ reference: parsePullRequestReference(URL)!, sessionStore: store }))[0]!.session.id;
  const links = await listSessionPullRequestLinks({ sessionIds: [creator as never], sessionStore: store });
  const selection = buildSessionSelection([
    { directory: home.workspace, id: creator, title: "open a pull request", updatedAt: 2, pullRequests: links.get(creator) },
    { directory: home.workspace, id: "sess_other", title: "something else", updatedAt: 1 },
  ]);
  const item = selection.items.find((candidate) => candidate.id === creator)!;
  assert.match(item.secondary ?? "", /PR acme\/widgets#42/u);
  for (const pasted of [URL, "acme/widgets#42", "#42"]) {
    assert.ok(item.keywords?.some((keyword) => keyword.includes(pasted)), pasted);
    assert.ok(!selection.items.find((candidate) => candidate.id === "sess_other")!.keywords?.some((keyword) => keyword.includes(pasted)), pasted);
  }
});

test("the TUI's resume picker data carries the pull requests each session created", async () => {
  const deps = {
    env: home.env,
    cwd: () => home.workspace,
    listSessions: (options: Parameters<typeof listOrvletSessions>[0]) => listOrvletSessions({ ...options, sessionStore: store }),
    listSessionPullRequestLinks: (options: { sessionIds: readonly string[]; env?: NodeJS.ProcessEnv }) =>
      listSessionPullRequestLinks({ ...options, sessionIds: options.sessionIds as never, sessionStore: store }),
  } as never;
  const sessions = await listSessionsForTui(deps);
  const withLinks = sessions.filter((session) => session.pullRequests?.length);
  assert.equal(withLinks.length, 1, "only the session that created the pull request carries it");
  assert.equal(withLinks[0]?.pullRequests?.[0]?.url, URL);
  assert.ok(sessions.length >= 2, "sessions without pull requests are still listed");
});
