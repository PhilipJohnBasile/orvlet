// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/model-visible-messages-guard.test.ts
// specs/composer-context-references.md, "Private shell messages": the agent (core and bootstrap)
// reads stored messages for a model only through `readModelVisibleMessages`, or filters what it
// read with `modelVisibleMessages` (or, for another app, `withoutPrivateShellMessages`). This guard
// resolves, with the TypeScript checker, every access to a session store's `messages` member in the
// agent's packages (core, bootstrap, adapters, cli, tui, dynamic-workflow-runtime): a property access
// (`store.messages`, `deps.sessionStore.messages`, a cast or awaited store), a bracket access on a
// store, a destructuring from a store and `Reflect.get` on a store. A file with one must be listed
// below: a listed file either filters (and must contain the filter) or states why its result never
// leaves the owner.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "@orvlet/dynamic-workflow/typescript";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { MessageWithParts, SessionId } from "@orvlet/contracts";
import { readModelVisibleMessages } from "../src/session-context/private-messages.ts";

const PACKAGES_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCANNED = ["core", "bootstrap", "adapters", "cli", "tui", "dynamic-workflow-runtime"];

/** Readers whose result becomes model input or leaves the Mac: each must contain a filter. */
const FILTERING_READERS: Record<string, string> = {
  "core/src/session-context/private-messages.ts": "the accessor itself",
  "core/src/runtime/helpers/project-memory-extraction.ts": "the extraction snapshot passes modelVisibleMessages",
  "core/src/runtime/turn-briefs/input.ts": "the brief input passes modelVisibleMessages",
  "core/src/tool/handlers/read-internal-reference.ts": "task:// reads pass modelVisibleMessages",
  "bootstrap/src/session-transcript.ts": "an ACP client's replay passes withoutPrivateShellMessages",
  "bootstrap/src/session-catalog.ts": "an SDK program's session and subagent reads pass withoutPrivateShellMessages; fork copies the stored rows into a fork that hydration filters",
  "core/src/runtime/methods/switch-external-agent.ts":
    "the external agent hand-over passes modelVisibleMessages; history rehydration filters private rows",
  "bootstrap/src/local-session-conversation.ts": "a runner task's conversation passes modelVisibleMessages",
  "core/src/runtime/methods/turn-command-input.ts": "shared-context model input passes modelVisibleMessages",
  "bootstrap/src/orvlet-protocol/async-question-answer.ts": "question-answer context passes modelVisibleMessages",
  "bootstrap/src/orvlet-protocol/citation-check-operation.ts": "citation-check input passes modelVisibleMessages",
  "bootstrap/src/orvlet-protocol/v4-bridge-core-row-actions.ts": "retry prompt content passes modelVisibleMessages; other reads resolve owner-only row and checkpoint ids",
  "core/src/runtime/helpers/tool-output-index.ts": "ReadToolOutput finds saved-output hashes only in modelVisibleMessages",
  "bootstrap/src/acp/client-protocol/turn-pages.ts": "a protocol client's page of a stored task's turns and items passes modelVisibleMessages (specs/client-protocol-extensions.md)",
  "core/src/tool/handlers/read-attachment-reference.ts": "attachment reference reads pass modelVisibleMessages",
  "bootstrap/src/orvlet-protocol/last-model-request.ts": "the read-ahead assistant tail passes modelVisibleMessages",
  "core/src/runtime/methods/worker-task-completion.ts": "candidate worker answers pass modelVisibleMessages before becoming parent model input; recovery checks only anchor metadata",
};

/** Readers whose result is not model input as read and stays with the owner. */
const OWNER_READERS: Record<string, string> = {
  "core/src/runtime/methods/session-fork-commands.ts": "copies the stored rows into a fork; hydration filters them",
  "core/src/runtime/methods/workspace-fork.ts": "copies the stored rows into a fork; hydration filters them",
  "core/src/runtime/methods/stable-fork-boundary.ts": "finds a fork boundary by message id",
  "core/src/runtime/methods/steering-input-discard.ts": "reads only each message's source command id to skip prompts already in the transcript",
  "core/src/runtime/helpers/compact-up-to.ts": "finds the summarize-up-to split by message ids and roles; no content leaves",
  "core/src/runtime/methods/workspace-checkpoints.ts": "checkpoint bookkeeping by message id",
  "core/src/runtime/methods/checkpoint-tree.ts": "checkpoint bookkeeping by message id",
  "core/src/runtime/methods/rewind-message.ts": "rewind bookkeeping by message id",
  "core/src/runtime/methods/external-agent-elicitation-persistence.ts":
    "matches an anchor message id, role and turn id to supersede a pending elicitation entry; no content reaches a model",
  "core/src/runtime/methods/file-rewind-projection.ts": "owner-only file rewind: collects active-branch message ids to pick checkpoints; no content leaves",
  "core/src/runtime/methods/session-title.ts": "checks which user messages a rewind kept; sends nothing",
  "core/src/runtime/methods/event-durable-persistence.ts": "reads only persisted timeline timing for the event owner",
  "core/src/runtime/methods/resume.ts": "session hydration, which filters private rows (session-history-hydrator.ts)",
  "core/src/runtime/helpers/compact-preservation.ts": "compaction keeps provider-visible messages only (compact-session.ts)",
  "core/src/tool/handlers/read-session-context.ts": "buildSessionContextMaterial filters private rows",
  "bootstrap/src/app/dynamic-workflow-import.ts": "compares a transcript's length with a boundary",
  "bootstrap/src/app/script-workflow-utils.ts": "sums token and tool counts",
  "bootstrap/src/app/subagent-observation.ts": "a subagent child's own transcript (children have no private rows)",
  "bootstrap/src/app/workflow-actor-transcript.ts": "copies rows to seed an actor; its hydration filters them",
  "bootstrap/src/orvlet-protocol-v4/assistant-feedback-persistence.ts": "finds a message by id",
  "bootstrap/src/orvlet-protocol-v4/cold-event-materialization.ts": "the owner's conversation projection (rows are marked privateShell)",
  "bootstrap/src/orvlet-protocol-v4/persistent-command-facts.ts": "command bookkeeping by id",
  "bootstrap/src/orvlet-protocol/interrupted-files.ts": "the owner's interrupted-turn banner",
  "bootstrap/src/orvlet-protocol/server-operations.ts": "counts for /session (private rows excluded), subagent lists, fork seeds",
  "bootstrap/src/orvlet-protocol/turn-interruption-host.ts": "interrupted-turn detection",
  "bootstrap/src/cursor-import-refresh.ts": "compares the unchanged imported transcript within the owning atomic refresh",
  "bootstrap/src/orvlet-protocol/audit-log.ts": "hashes the owning transcript for a signed digest and stale-owner checks; raw content is not returned",
  "bootstrap/src/orvlet-protocol/v4-bridge-core-forks.ts": "resolves fork metadata and editable row ids; fork hydration filters private rows",
  "bootstrap/src/orvlet-protocol/v4-bridge-gateway-hydration.ts": "loads the owner's conversation projection with privateShell row markers",
  "bootstrap/src/orvlet-protocol/v4-bridge-stored-summaries.ts": "bounded local profile activity previews stay with the owner and are not model input",
  "bootstrap/src/acp/session-snapshot.ts": "SDK session export to the embedding program's own adapter (specs/sdk-session-storage.md): the exact stored rows, private rows still marked hidden, round-trip into the scratch database, whose hydration filters them",
  "bootstrap/src/orvlet-protocol/permission-rule-proposals.ts": "Suggest rules reads approved tool calls for the owner's Settings dialog; nothing is sent or saved until the user accepts (specs/tool-approvals.md)",
  "bootstrap/src/orvlet-protocol/turn-interruption-shutdown.ts": "finds the last turn's anchor message id for the shutdown marker",
  "bootstrap/src/acp/handoff-checkpoint-resume.ts": "compares the stored transcript's length with the checkpoint's; no content leaves",
  "bootstrap/src/app/handoff-checkpoint.ts": "the checkpoint snapshot copies the exact stored rows to the owner's checkpoint file; resume imports them into a store whose hydration filters private rows",
  "core/src/runtime/methods/assistant-message-edit.ts": "finds the assistant message to edit by id and rebuilds history through hydration, which filters private rows",
  "core/src/project-interview/legacy.ts": "checks completed tool names and paths to identify legacy interviews",
  "bootstrap/src/orvlet-protocol/unstarted-run-retry-owner.ts": "checks command anchors, timestamps and interruption state for retry admission",
};

/** A `messages` member of a session store (or another store of transcripts). */
function isStoreMessages(symbol: ts.Symbol | undefined): boolean {
  for (const declaration of symbol?.declarations ?? []) {
    if (declaration.getSourceFile().fileName.includes("session-store.port")) return true;
    const owner = declaration.parent;
    const name = owner && (ts.isInterfaceDeclaration(owner) || ts.isClassDeclaration(owner)) ? owner.name?.text ?? "" : "";
    if (/(?:Store|Transcripts?)(?:Port)?$/u.test(name)) return true;
  }
  return false;
}

function storeTyped(checker: ts.TypeChecker, node: ts.Node): boolean {
  const type = checker.getTypeAtLocation(node);
  const types = type.isUnion() ? type.types : [type];
  return types.some((part) => isStoreMessages(checker.getPropertyOfType(part, "messages")));
}

/** Every file (package-relative, `pkg/src/...`) that reads a store's `messages` in any form. */
function scanReaders(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const pkg of SCANNED) {
    const directory = join(PACKAGES_ROOT, pkg);
    const config = ts.readConfigFile(join(directory, "tsconfig.json"), ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, directory);
    const program = ts.createProgram({ rootNames: parsed.fileNames, options: { ...parsed.options, noEmit: true } });
    const checker = program.getTypeChecker();
    for (const file of program.getSourceFiles()) {
      if (!file.fileName.startsWith(join(directory, "src")) || /\.test\.tsx?$/u.test(file.fileName)) continue;
      const forms: string[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAccessExpression(node) && node.name.text === "messages" && isStoreMessages(checker.getSymbolAtLocation(node.name))) {
          forms.push("property");
        } else if (ts.isElementAccessExpression(node) && storeTyped(checker, node.expression)) {
          forms.push("element");
        } else if (
          ts.isBindingElement(node) &&
          ((node.propertyName ?? node.name).getText(file) === "messages") &&
          ts.isObjectBindingPattern(node.parent) &&
          storeTyped(checker, node.parent)
        ) {
          forms.push("destructuring");
        } else if (
          ts.isCallExpression(node) &&
          node.expression.getText(file) === "Reflect.get" &&
          node.arguments[0] !== undefined &&
          storeTyped(checker, node.arguments[0])
        ) {
          forms.push("Reflect.get");
        }
        ts.forEachChild(node, visit);
      };
      visit(file);
      if (forms.length > 0) found.set(relative(PACKAGES_ROOT, file.fileName).split("\\").join("/"), forms);
    }
  }
  return found;
}

let scanned: Map<string, string[]> | undefined;
function readers(): string[] {
  scanned ??= scanReaders();
  return [...scanned.keys()].sort();
}

const FILTER = /\b(?:readModelVisibleMessages|modelVisibleMessages|withoutPrivateShellMessages)\s*\(/u;

test("every reader of stored messages in the agent's packages is listed with its reason", () => {
  const unexpected = readers().filter((path) => !(path in FILTERING_READERS) && !(path in OWNER_READERS));
  assert.deepEqual(
    unexpected,
    [],
    "Read stored messages for a model with readModelVisibleMessages, or list the file here with the reason",
  );
});

test("every listed reader still reads (the list does not go stale)", () => {
  const found = new Set(readers());
  const stale = [...Object.keys(FILTERING_READERS), ...Object.keys(OWNER_READERS)].filter((path) => !found.has(path));
  assert.deepEqual(stale, []);
});

test("the detector sees every form of reading a store's messages", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "orvlet-guard-"));
  try {
    const source = `
      interface SessionStore { messages(input: { sessionID: string }): Promise<string[]>; getSession(id: string): unknown }
      declare const store: SessionStore;
      declare const deps: { sessionStore: SessionStore };
      declare function open(): Promise<SessionStore>;
      declare const key: "messages";
      export const direct = store.messages({ sessionID: "a" });
      export const bound = store.messages;
      export const inObject = { readMessages: deps.sessionStore.messages };
      export async function awaited() { const { messages } = await open(); return messages; }
      export function cast(value: unknown) { const { messages: read } = value as SessionStore; return read; }
      export function typed(value: SessionStore) { const { messages } = value; return messages; }
      export const reflected = Reflect.get(store, "messages");
      export const indexed = store[key];
    `;
    const path = join(dir, "sample.ts");
    await writeFile(path, source);
    const program = ts.createProgram({ rootNames: [path], options: { strict: true, noEmit: true, lib: ["lib.es2022.d.ts"] } });
    const checker = program.getTypeChecker();
    const file = program.getSourceFile(path)!;
    const counts: Record<string, number> = {};
    const visit = (node: ts.Node): void => {
      let form: string | undefined;
      if (ts.isPropertyAccessExpression(node) && node.name.text === "messages" && isStoreMessages(checker.getSymbolAtLocation(node.name))) form = "property";
      else if (ts.isElementAccessExpression(node) && storeTyped(checker, node.expression)) form = "element";
      else if (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText(file) === "messages" && ts.isObjectBindingPattern(node.parent) && storeTyped(checker, node.parent)) form = "destructuring";
      else if (ts.isCallExpression(node) && node.expression.getText(file) === "Reflect.get" && node.arguments[0] && storeTyped(checker, node.arguments[0])) form = "Reflect.get";
      if (form) counts[form] = (counts[form] ?? 0) + 1;
      ts.forEachChild(node, visit);
    };
    visit(file);
    assert.deepEqual(counts, { property: 3, destructuring: 3, "Reflect.get": 1, element: 1 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filtering readers contain the filter; reviewers and the advisor use the accessor", () => {
  for (const path of Object.keys(FILTERING_READERS)) {
    assert.match(readFileSync(join(PACKAGES_ROOT, path), "utf8"), FILTER, `${path} filters private rows`);
  }
  for (const path of [
    "core/src/runtime/review-loops.ts",
    "core/src/runtime/tool-call-review.ts",
    "core/src/runtime/advisor.ts",
    "core/src/runtime/approval-review.ts",
  ]) {
    const text = readFileSync(join(PACKAGES_ROOT, path), "utf8");
    assert.ok(!readers().includes(path), `${path} reads raw messages`);
    assert.match(text, /readModelVisibleMessages\(/u, `${path} uses the accessor`);
  }
});

test("readModelVisibleMessages leaves out private rows and reads a store failure as no messages", async () => {
  const row = (id: string, source?: string): MessageWithParts =>
    ({
      info: {
        id,
        sessionID: "sess_a",
        role: "user",
        time: { created: 1 },
        ...(source
          ? {
              semantics: {
                origin: "real_user",
                kind: "user_prompt",
                source,
                uiVisibility: "visible",
                providerVisibility: "hidden",
                transcriptVisibility: "visible",
              },
            }
          : {}),
      },
      parts: [],
    }) as unknown as MessageWithParts;
  const store = {
    messages: async () => [row("a"), row("b", "composer_shell_private"), row("c", "composer_shell"), row("d")],
  };
  const visible = await readModelVisibleMessages(store as never, "sess_a" as SessionId);
  assert.deepEqual(
    visible.map((message) => message.info.id),
    ["a", "d"],
  );
  const failing = { messages: async () => Promise.reject(new Error("locked")) };
  assert.deepEqual(await readModelVisibleMessages(failing as never, "sess_a" as SessionId), []);
  assert.deepEqual(await readModelVisibleMessages(undefined, "sess_a" as SessionId), []);
});
