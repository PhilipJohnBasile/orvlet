// Shared driver of the forked-subagent end-to-end tests (specs/forked-subagents.md): the real
// protocol agent (fake desktop Host) and a scripted OpenAI-compatible model on 127.0.0.1. The task
// runs a private `!!` command, then its first agent step calls Agent with the `forker` profile.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

export type Body = Record<string, unknown>;
export type Message = { role: string; content?: unknown };
export const messages = (body: Body) => (body.messages as Message[]) ?? [];
export const text = (message: Message | undefined) =>
  typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");
export const toolNames = (body: Body) =>
  ((body.tools as Array<{ function?: { name?: string } }>) ?? []).map((tool) => tool.function?.name);
export const leadingSystem = (list: Message[]) => {
  let count = 0;
  while (count < list.length && list[count]!.role === "system") count += 1;
  return count;
};
const lastUser = (body: Body) => text(messages(body).filter((message) => message.role === "user").at(-1));

export interface ForkRunOptions {
  apiExtra?: Record<string, unknown>;
  childCallsAgent?: boolean;
  childCallsWrite?: boolean;
  fork?: boolean;
  profileExtra?: string;
  /** Where the `forker` profile lives (default: the user's profile folder). */
  where?: "user" | "project";
  /** Folder trust decision written before the task starts. */
  trust?: "trusted" | "untrusted";
  /** A user profile of the same name, written in addition to a project `forker`. */
  userProfile?: string;
  contextWindow?: number;
  reportPromptTokens?: boolean;
  parentPad?: string;
  extraModelIds?: string[];
}

export function forkerProfile(options: Pick<ForkRunOptions, "fork" | "profileExtra">, prompt = "You summarize."): string {
  return `---\nname: forker\ndescription: Continues from the parent's conversation\n${options.fork === false ? "" : "fork: true\n"}${options.profileExtra ?? ""}---\n${prompt}\n`;
}

export async function runFork(options: ForkRunOptions = {}) {
  const parentRequests: Body[] = [];
  const childRequests: Body[] = [];
  let parentSteps = 0;
  let childSteps = 0;
  const respond = (body: Body): ModelStep => {
    if (lastUser(body).includes("[[CHILD]]")) {
      childRequests.push(body);
      childSteps += 1;
      if (options.childCallsWrite && childSteps === 1) {
        return { toolCall: { name: "Write", arguments: { file_path: "fork-wrote.txt", content: "no" } } };
      }
      if (options.childCallsAgent && childSteps === 1) {
        return { toolCall: { name: "Agent", arguments: { description: "Nested", prompt: "nested", subagent_type: "general-purpose" } } };
      }
      return { text: "Child done." };
    }
    if (lastUser(body).includes("[[PARENT]]")) {
      parentRequests.push(body);
      parentSteps += 1;
      if (parentSteps === 1) {
        return { toolCall: { name: "Agent", arguments: { description: "Forked helper", prompt: "[[CHILD]] Summarize what we did.", subagent_type: "forker" } } };
      }
      return { text: "Parent done." };
    }
    return { text: "Fixture title" };
  };
  const harness = await startProtocolAgent(respond, {
    modelProperties: { contextWindow: options.contextWindow ?? 200_000, promptProfile: "full" },
    ...(options.apiExtra ? { apiExtra: options.apiExtra } : {}),
    ...(options.reportPromptTokens ? { reportPromptTokensFromBody: true } : {}),
    ...(options.extraModelIds ? { extraModelIds: options.extraModelIds } : {}),
  });
  const userAgents = join(harness.home.home, ".orvlet", "agents");
  const projectAgents = join(harness.home.workspace, ".orvlet", "agents");
  const folder = options.where === "project" ? projectAgents : userAgents;
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "forker.md"), forkerProfile(options));
  if (options.userProfile) {
    await mkdir(userAgents, { recursive: true });
    await writeFile(join(userAgents, "forker.md"), options.userProfile);
  }
  if (options.trust) {
    await writeFile(
      join(harness.home.home, ".orvlet", "cli", "folder-trust.json"),
      JSON.stringify({ version: 1, migrated: true, folders: { [harness.home.workspace]: { decision: options.trust, decidedAt: 1, source: "prompt" } } }),
    );
  }
  const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  await harness.host.command("sendText", sessionId, { text: "!!printf PRIV%s MARKER" });
  await new Promise((done) => setTimeout(done, 500));
  await harness.host.command("sendText", sessionId, { text: `Question ${options.parentPad ?? ""} [[PARENT]]: fork a helper.` });
  await harness.host.waitForAnswer(sessionId, "Parent done.", 90_000);
  return { harness, sessionId, parentRequests, childRequests };
}

export async function childSessionOf(harness: ProtocolAgentHarness, sessionId: string): Promise<string> {
  const response = await harness.host.call("session/subagents", { sessionId, endedLimit: 20 });
  const result = response.result as { running: Array<{ childSessionId: string }>; ended: { items: Array<{ childSessionId: string }> } };
  const id = result.ended.items[0]?.childSessionId ?? result.running[0]?.childSessionId;
  assert.ok(id, JSON.stringify(result));
  return id;
}

/** Whether a request carries the parent's conversation (the seed). */
export const seeded = (body: Body) => /fork a helper\./u.test(JSON.stringify(body.messages));
