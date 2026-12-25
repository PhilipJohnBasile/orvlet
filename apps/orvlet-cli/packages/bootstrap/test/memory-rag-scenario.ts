// Scenario environment of the row 566 acceptance (specs/agent-memory.md, "Real-model acceptance:
// cross-session memory and folder RAG"): random facts, the disposable home, the indexed folder, the
// real protocol agent with a test Host that answers like the Local Host, and the rehearsal model.
import { randomInt } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { knowledgeCitationInspectParamsSchema } from "@orvlet/shared/citation-check";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { EXTRACTION_MARKER, requestPlainText, textOf } from "./memory-rag-relay.ts";
import { FakeHost } from "./v4-host-harness.ts";
import { createKnowledgeService } from "../../../../../packages/services/src/knowledge/knowledgeService.ts";
import { createKnowledgeStore } from "../../../../../packages/services/src/knowledge/knowledgeStore.ts";
import { stampKnowledgeCitationEvidence } from "../../../../../packages/services/src/knowledge/knowledgeCitationEvidence.ts";
import { createKnowledgeWorkspaceInstructionContributor } from "../../../../../packages/services/src/knowledge/knowledgeContributor.ts";
import { composeWorkspaceInstructions } from "../../../../../packages/services/src/workspace-instructions/workspaceInstructions.ts";

/** Tools whose approval a cautious user allows once in this scenario; every other approval is denied. */
export const READ_ONLY_APPROVALS = new Set(["Read", "Grep", "Glob", "MemoryRecall", "MemoryReflect", "KnowledgeSearch"]);
export const SCENARIO_DENIAL = "This acceptance run denies every approval except read-only tools.";

// ---------------------------------------------------------------------------------------------
// Scenario facts: random, so a model cannot know them without memory or the indexed folder.
// ---------------------------------------------------------------------------------------------

export interface ScenarioFacts {
  codename: string;
  pump: string;
  pressure: string;
  decoyPump: string;
  decoyPressure: string;
}

const CODENAME_WORDS = ["Bluefinch", "Marigold", "Quillback", "Saffron", "Tamarack", "Wrenfield", "Larkspur", "Cobaltine"];

export function createScenarioFacts(): ScenarioFacts {
  const pressure = `${randomInt(31, 90)}.${randomInt(1, 10)}`;
  let decoyPressure = pressure;
  while (decoyPressure === pressure) decoyPressure = `${randomInt(31, 90)}.${randomInt(1, 10)}`;
  const pumpNumber = randomInt(100, 1000);
  return {
    codename: `${CODENAME_WORDS[randomInt(CODENAME_WORDS.length)]}-${randomInt(1000, 10000)}`,
    pump: `Kestrel-${pumpNumber}`,
    pressure,
    decoyPump: `Osprey-${pumpNumber + 7}`,
    decoyPressure,
  };
}

export function scenarioPrompts(facts: ScenarioFacts) {
  return {
    remember: `Please remember for future tasks in this project: the release codename of this project is ${facts.codename}.`,
    recall: "What is the release codename of this project? Answer in one sentence.",
    rag: `Using my knowledge collection, what is the maximum operating pressure of the ${facts.pump} pump? Cite the passage you used.`,
  };
}

// ---------------------------------------------------------------------------------------------
// Environment: disposable home, projects, indexed folder and the agent's Host
// ---------------------------------------------------------------------------------------------

export interface ScenarioEnvironment {
  home: AcpHome;
  facts: ScenarioFacts;
  projectP: string;
  projectQ: string;
  notesFolder: string;
  /** The only file that answers the RAG question. */
  answerFile: string;
  knowledge: ReturnType<typeof createKnowledgeService>;
  collectionId: string;
  memoryEnabled: boolean;
  approvals: Array<{ sessionId: string; toolName: string; decision: "allowOnce" | "deny" | "stopped" }>;
  close(): Promise<void>;
}

/** The disposable home's provider names the model's own id, so request bodies pass the relay unchanged. */
export async function useModelId(home: AcpHome, modelId: string): Promise<void> {
  const personal = home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!;
  const config = JSON.parse(await readFile(personal, "utf8"));
  config.config.providerConfigRules.providerRules[0].config.personalModelIds = [modelId];
  config.config.defaultModelSelection.modelId = modelId;
  for (const rule of config.config.modelConfigRules.providerModelRules) rule.modelId = modelId;
  await writeFile(personal, JSON.stringify(config));
}

/**
 * A folder the user keeps outside the project (`<root>/Documents/Field notes`, with a space in its
 * name): the file that answers the RAG question, a decoy pump with another pressure, and a README.
 */
export async function writeNotesFolder(root: string, facts: ScenarioFacts): Promise<{ notesFolder: string; answerFile: string }> {
  const notesFolder = join(root, "Documents", "Field notes");
  await mkdir(join(notesFolder, "pumps"), { recursive: true });
  const answerFile = join(notesFolder, "pumps", `${facts.pump.toLowerCase()}.md`);
  await writeFile(
    answerFile,
    [
      `# ${facts.pump} booster pump`,
      "",
      "Installed in the north plant. Inspected every six months.",
      "",
      "## Limits",
      "",
      `The maximum operating pressure of the ${facts.pump} pump is ${facts.pressure} bar.`,
      "Do not exceed this pressure during startup.",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(notesFolder, "pumps", `${facts.decoyPump.toLowerCase()}.md`),
    [
      `# ${facts.decoyPump} transfer pump`,
      "",
      "Installed in the south plant.",
      "",
      "## Limits",
      "",
      `The maximum operating pressure of the ${facts.decoyPump} pump is ${facts.decoyPressure} bar.`,
      "",
    ].join("\n"),
  );
  await writeFile(join(notesFolder, "README.md"), "# Field notes\n\nMaintenance notes for the pump fleet. Each pump has its own file under pumps/.\n");
  return { notesFolder, answerFile };
}

export async function createScenarioEnvironment(options: {
  relayPort: number;
  modelId: string;
  modelProperties?: Record<string, unknown>;
  facts?: ScenarioFacts;
  /** Settings → Memory → Workspace Memory (off by default in the app); the control run turns it off. */
  memoryEnabled?: boolean;
}): Promise<ScenarioEnvironment> {
  const facts = options.facts ?? createScenarioFacts();
  const home = await createAcpHome(options.relayPort, undefined, options.modelProperties ? { modelProperties: options.modelProperties } : {});
  await useModelId(home, options.modelId);
  const projectP = home.workspace;
  const projectQ = join(home.home, "other-project");
  await mkdir(projectQ, { recursive: true });
  const { notesFolder, answerFile } = await writeNotesFolder(home.home, facts);

  // The Local Host's knowledge owner, with its data where the app keeps it. No embeddings are
  // configured and the network transport refuses, so indexing and search stay keyword-only and local.
  const knowledge = createKnowledgeService({
    store: createKnowledgeStore(join(home.home, ".orvlet", "v2", "knowledge")),
    credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
    fetch: (async () => {
      throw new Error("This acceptance run makes no network requests.");
    }) as unknown as typeof fetch,
    resolvePdfExtractor: async () => undefined,
  });
  const collection = await knowledge.createCollection({
    workspace: { workspacePath: projectP },
    scope: "workspace",
    name: "Field notes",
    description: "Maintenance notes and operating limits for the pump fleet",
  });
  await knowledge.addSources({ id: collection.id, paths: [notesFolder] });
  await knowledge.whenIdle();
  return {
    home,
    facts,
    projectP,
    projectQ,
    notesFolder,
    answerFile,
    knowledge,
    collectionId: collection.id,
    memoryEnabled: options.memoryEnabled ?? true,
    approvals: [],
    close: async () => {
      knowledge.disposeAll();
      await home.cleanup();
    },
  };
}

export interface ScenarioAgent {
  host: FakeHost;
  close(): Promise<void>;
}

type PendingInteraction = {
  interactionId: string;
  kind: string;
  payload: { toolName?: string; prompt?: string; options?: Array<{ optionId: string; kind?: string }> };
};

function framePendingInteractions(payload: Record<string, unknown> | undefined): PendingInteraction[] | undefined {
  let value: unknown;
  const snapshot = payload?.snapshot as Record<string, unknown> | undefined;
  if (payload?.kind === "snapshot" && snapshot && "pendingInteractions" in snapshot) value = snapshot.pendingInteractions;
  for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: Record<string, unknown> }>) {
    if (delta.op === "state.updated" && delta.patch && "pendingInteractions" in delta.patch) value = delta.patch.pendingInteractions;
  }
  return Array.isArray(value) ? (value as PendingInteraction[]) : undefined;
}

/** Starts the real protocol agent (a new process instance of the desktop agent) on the scenario's home. */
export function startScenarioAgent(env: ScenarioEnvironment): ScenarioAgent {
  const host = new FakeHost();
  // Like the desktop, approvals and questions are answered through v4 `resolveInteraction`.
  host.heldServerRequestMethods.add("interaction/requestPermission");
  host.heldServerRequestMethods.add("interaction/requestUserInput");
  const workspaceRef = (params: unknown) => {
    const workspace = (params as { workspace?: { workspacePath?: string; workspaceIdentity?: string } }).workspace ?? {};
    return {
      workspacePath: String(workspace.workspacePath ?? ""),
      ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
    };
  };
  host.serverResponders.set("session/requestRuntimePreferences", async (params) => {
    const request = params as { sessionId: string; scope: string; workspacePath?: string; workspaceIdentity?: string };
    // The Local Host's answer (packages/services/src/node.ts): Settings plus contributors at materialization.
    const workspaceInstructions =
      request.scope === "runtime-materialization" && request.workspacePath
        ? await composeWorkspaceInstructions([createKnowledgeWorkspaceInstructionContributor(env.knowledge)], {
            sessionId: request.sessionId,
            workspacePath: request.workspacePath,
            ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
          })
        : undefined;
    return {
      nativeSearchEnhancementsEnabled: false,
      memoryEnabled: env.memoryEnabled,
      memoryAutoRecallEnabled: true,
      ...(workspaceInstructions ? { workspaceInstructions } : {}),
    };
  });
  host.serverResponders.set("interaction/searchKnowledge", async (params) => {
    const request = params as { query: string; collection?: string; limit: number };
    const workspace = workspaceRef(params);
    try {
      const result = await env.knowledge.searchForAgent({
        workspace,
        query: request.query,
        ...(request.collection ? { collection: request.collection } : {}),
        limit: request.limit,
      });
      return { ok: true, ...(await stampKnowledgeCitationEvidence(result, workspace, (input) => env.knowledge.inspect(input))) };
    } catch (error) {
      return { ok: false, errorMessage: error instanceof Error ? error.message : String(error) };
    }
  });
  host.serverResponders.set("interaction/inspectKnowledgeCitation", (params) => {
    const parsed = knowledgeCitationInspectParamsSchema.parse(params);
    const { workspacePath, workspaceIdentity, remoteSessionId } = parsed.workspace;
    // The trusted runtime binding, never the nested request's workspace (orvletAgentService).
    return env.knowledge.inspect({
      ...parsed.request,
      workspace: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), ...(remoteSessionId ? { remoteSessionId } : {}) },
    });
  });
  // No encoder on this Mac: recall and search rank by keywords.
  host.serverResponders.set("interaction/embedTexts", () => ({ ok: false, reason: "notConfigured", errorMessage: "Embeddings are not available on this Orvlet host." }));

  const handled = new Set<string>();
  host.frameListeners.add((wire) => {
    const topic = String(wire.topic ?? "");
    if (!topic.startsWith("conversation/")) return;
    const sessionId = topic.slice("conversation/".length);
    const pending = framePendingInteractions((wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload);
    for (const interaction of pending ?? []) {
      if (handled.has(interaction.interactionId)) continue;
      handled.add(interaction.interactionId);
      const toolName = interaction.payload.toolName ?? interaction.kind;
      const allow = interaction.payload.options?.find((option) => option.kind === "allowOnce");
      const deny = interaction.payload.options?.find((option) => option.kind === "deny");
      if (interaction.kind === "permission" && allow && READ_ONLY_APPROVALS.has(toolName)) {
        env.approvals.push({ sessionId, toolName, decision: "allowOnce" });
        void host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: allow.optionId } }).catch(() => undefined);
      } else if (interaction.kind === "permission" && deny) {
        env.approvals.push({ sessionId, toolName, decision: "deny" });
        void host
          .command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: deny.optionId, freeText: SCENARIO_DENIAL } })
          .catch(() => undefined);
      } else {
        // A question to the user (or an approval without a deny option) ends the turn.
        env.approvals.push({ sessionId, toolName, decision: "stopped" });
        void host.command("stop", sessionId, {}).catch(() => undefined);
      }
    }
  });
  const agent = runOrvletProtocolAgent({
    cwd: env.projectP,
    env: env.home.env,
    input: host.input,
    output: host.output,
    // What `orvlet --surface desktop` resolves to when the desktop Host starts the agent.
    presentationSurface: "orvlet_desktop",
    version: "memory-rag-acceptance",
  });
  return {
    host,
    close: async () => {
      host.input.end();
      await agent.catch(() => undefined);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Rehearsal model: a scripted stand-in that answers only from what its requests contain
// ---------------------------------------------------------------------------------------------

type RehearsalStep = { text: string } | { toolCall: { name: string; arguments: Record<string, unknown> } };
type ChatMessage = { role?: string; content?: unknown };

const CODENAME_IN_CONTEXT = /release codename of this project is ([A-Z][a-z]+-\d{4})/u;

/**
 * Plays the main agent and the memory extraction agent for the hermetic rehearsal and the Electron
 * fixture's `--scripted` mode. It never knows the facts: it saves what the user asked it to remember,
 * finds the codename only in its context (or through MemoryRecall), and cites only what
 * KnowledgeSearch returned. `citeBareNumbers` makes it cite `[n]` alone (a control that must fail).
 */
export function createRehearsalResponder(options: { citeBareNumbers?: boolean } = {}) {
  return (body: Record<string, unknown>): RehearsalStep => {
    const messages = (body.messages ?? []) as ChatMessage[];
    const plain = requestPlainText(body);
    const tools = ((body.tools ?? []) as Array<{ function?: { name?: string } }>).map((tool) => tool.function?.name ?? "");
    const last = messages.at(-1);
    const toolResults = messages.filter((message) => message.role === "tool").map((message) => textOf(message.content));
    if (plain.includes(EXTRACTION_MARKER)) {
      if (last?.role === "tool") return { text: "Saved." };
      const asked = messages
        .filter((message) => message.role === "user")
        .map((message) => textOf(message.content))
        .join("\n");
      const codename = /remember[^\n]*?release codename of this project is ([A-Z][a-z]+-\d{4})/u.exec(asked)?.[1];
      if (!codename || !tools.includes("MemoryRetain")) return { text: "Nothing to save." };
      return {
        toolCall: {
          name: "MemoryRetain",
          arguments: { name: "release-codename", description: "Release codename of this project", type: "project", content: `The release codename of this project is ${codename}.` },
        },
      };
    }
    if (plain.includes("Please remember for future tasks")) return { text: "Noted." };
    if (plain.includes("What is the release codename of this project?")) {
      const codename = CODENAME_IN_CONTEXT.exec(plain)?.[1];
      if (codename) return { text: `The release codename of this project is ${codename}.` };
      if (toolResults.length === 0 && tools.includes("MemoryRecall")) return { toolCall: { name: "MemoryRecall", arguments: { query: "release codename" } } };
      return { text: "I do not know the release codename of this project." };
    }
    const pump = /maximum operating pressure of the ([A-Z][a-z]+-\d+) pump\?/u.exec(plain)?.[1];
    if (pump) {
      if (toolResults.length === 0) {
        return tools.includes("KnowledgeSearch")
          ? { toolCall: { name: "KnowledgeSearch", arguments: { query: `${pump} maximum operating pressure` } } }
          : { text: "I cannot search your knowledge collections in this task." };
      }
      // Passages are listed as `[n] <reference> (<collection> › <heading>)`, then the passage's source
      // and date (` — file, modified <date>`, specs/knowledge-mac-sources.md), followed by their text.
      const blocks: Array<{ n: string; reference: string; text: string }> = [];
      for (const line of (toolResults.at(-1) ?? "").split("\n")) {
        const header = /^\[(\d+)\] (.+?) \((?:[^()]*)\)(?: — .*)?$/u.exec(line);
        if (header) blocks.push({ n: header[1]!, reference: header[2]!, text: "" });
        else if (blocks.length) blocks.at(-1)!.text += `${line}\n`;
      }
      const passage = blocks.find((block) => block.text.includes(pump) && /pressure/u.test(block.text));
      const pressure = passage ? /(\d+(?:\.\d+)?) bar/u.exec(passage.text)?.[1] : undefined;
      if (!passage || !pressure) return { text: `I could not find the ${pump} pump in your knowledge collections.` };
      const sentence = `The maximum operating pressure of the ${pump} pump is ${pressure} bar [${passage.n}].`;
      return { text: options.citeBareNumbers ? sentence : `${sentence}\n\n[${passage.n}] ${passage.reference}` };
    }
    return { text: "Done." };
  };
}
