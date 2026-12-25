// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpAppDocumentCoeditRow1621.test.ts
// Row 1621 (specs/mcp-apps.md, "Document co-editing from a side panel"): a protocol-only fixture
// app against the real bridge, negotiated handlers and ports with an in-memory document owner.
// Targeted edits by stable id apply only after the user approves; declines, stale bases,
// ambiguous anchors and second instances write or read nothing they should not.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  MCP_APP_ERRORS,
  McpAppBridgeHost,
  type JsonRpcMessage,
  type McpAppNegotiatedPorts,
} from "../src/artifacts/mcpAppBridge.js";
import {
  normalizeDocumentPath,
  parseMcpAppDocumentBinding,
} from "../src/artifacts/mcpAppDocumentCoedit.js";
import { describeMcpAppNegotiatedCapabilities } from "../src/artifacts/mcpAppHostCapabilities.js";
import {
  McpAppInstanceStore,
  type McpAppInstanceIdentity,
} from "../src/artifacts/mcpAppInstanceStore.js";
import {
  createMcpAppNegotiatedPorts,
  type McpAppConfirm,
  type McpAppDocumentSource,
  type McpAppStatefulSource,
} from "../src/artifacts/mcpAppNegotiatedPorts.js";

const WORKSPACE = "/home/a/project";
const DOC_PATH = "notes/checklist.md";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * The in-memory file owner with the editor save's hash guard: a write conflicts, never forces.
 * Its undo history and guarded export mirror the Host owner's (row 1621): every write records
 * what it replaced, undo/redo and export are guarded by the observed hashes.
 */
class FakeDocument {
  text: string;
  writes = 0;
  past: string[] = [];
  future: string[] = [];
  exports = new Map<string, string>();
  constructor(text: string) {
    this.text = text;
  }
  /** A save by the user through the same owner (records history like any write). */
  userSave(newText: string): void {
    this.past.push(this.text);
    this.future = [];
    this.text = newText;
    this.writes += 1;
  }
  source(): McpAppDocumentSource {
    const step = async (direction: "undo" | "redo", baseRevision: string) => {
      if (baseRevision !== sha256(this.text)) return { status: "changed" as const };
      const from = direction === "undo" ? this.past : this.future;
      const to = direction === "undo" ? this.future : this.past;
      const target = from.pop();
      if (target === undefined) return { status: "nothing" as const };
      to.push(this.text);
      this.text = target;
      this.writes += 1;
      return { status: "applied" as const, revision: sha256(this.text) };
    };
    return {
      relativePath: DOC_PATH,
      read: async () => ({ revision: sha256(this.text), text: this.text }),
      write: async (baseRevision, newText) => {
        if (baseRevision !== sha256(this.text)) return { status: "changed" as const };
        this.past.push(this.text);
        this.future = [];
        this.text = newText;
        this.writes += 1;
        return { status: "applied" as const, revision: sha256(this.text) };
      },
      undo: (baseRevision) => step("undo", baseRevision),
      redo: (baseRevision) => step("redo", baseRevision),
      targetState: async (targetPath) => {
        const existing = this.exports.get(targetPath);
        return existing === undefined ? { exists: false as const } : { exists: true as const, revision: sha256(existing) };
      },
      exportCopy: async (baseRevision, targetPath, expectedTargetRevision) => {
        if (baseRevision !== sha256(this.text)) return { status: "changed-source" as const };
        const existing = this.exports.get(targetPath);
        const matches =
          expectedTargetRevision === null
            ? existing === undefined
            : existing !== undefined && sha256(existing) === expectedTargetRevision;
        if (!matches) return { status: "changed-target" as const };
        this.exports.set(targetPath, this.text);
        return { status: "exported" as const, revision: sha256(this.text) };
      },
    };
  }
}

function identity(overrides: Partial<McpAppInstanceIdentity> = {}): McpAppInstanceIdentity {
  return {
    workspaceKey: WORKSPACE,
    remoteSessionId: null,
    taskId: "task-1",
    toolCallId: "call-1",
    serverName: "fixture",
    resourceUri: "ui://fixture/checklist",
    ...overrides,
  };
}

class ProtocolOnlyApp {
  private nextId = 1;
  readonly inbox: JsonRpcMessage[] = [];
  hostCapabilities: Record<string, unknown> = {};
  constructor(private readonly host: McpAppBridgeHost) {}
  deliver(message: JsonRpcMessage): void {
    this.inbox.push(message);
  }
  async request(method: string, params: unknown = {}): Promise<JsonRpcMessage | undefined> {
    const id = this.nextId++;
    await this.host.receive(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return this.inbox.find((message) => message.id === id);
  }
  async initialize(): Promise<void> {
    const reply = await this.request("ui/initialize", { protocolVersion: "2025-06-18" });
    const result = reply?.result as { hostCapabilities: Record<string, unknown> };
    this.hostCapabilities = result.hostCapabilities;
    await this.host.receive(
      JSON.stringify({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }),
    );
  }
  coedit(): Record<string, unknown> | null {
    const experimental = this.hostCapabilities.experimental as Record<string, unknown> | undefined;
    return (experimental?.["orvlet/document-coedit"] as Record<string, unknown>) ?? null;
  }
}

function harness(
  options: {
    document?: FakeDocument | null;
    confirm?: McpAppConfirm;
    store?: McpAppInstanceStore;
    appIdentity?: McpAppInstanceIdentity;
    stateful?: boolean;
  } = {},
) {
  const store = options.store ?? new McpAppInstanceStore(() => "m");
  const notices: string[] = [];
  const asked: Array<{ title: string; description: string }> = [];
  const bindings =
    options.document === undefined
      ? new FakeDocument("# List\n- [ ] milk\n- [ ] eggs\n")
      : options.document;
  const stateful: McpAppStatefulSource | undefined =
    options.stateful === false
      ? undefined
      : {
          instance: options.appIdentity ?? identity(),
          modelContextWorkspacePath: WORKSPACE,
          ...(bindings ? { document: bindings.source() } : {}),
        };
  const mountId = stateful ? store.attach(stateful.instance, "rev-1") : "";
  const confirm: McpAppConfirm = async (request) => {
    asked.push({ title: request.title, description: request.description });
    return options.confirm ? options.confirm(request) : "allowed";
  };
  const negotiated: McpAppNegotiatedPorts | undefined = stateful
    ? createMcpAppNegotiatedPorts({
        stateful,
        mountId,
        serverName: "fixture",
        confirm,
        applyDisplayMode: () => undefined,
        notice: (message) => notices.push(message),
        store,
      })
    : undefined;
  let app!: ProtocolOnlyApp;
  const host = new McpAppBridgeHost(
    {
      serverName: "fixture",
      toolName: "open_checklist",
      hostVersion: "1",
      theme: "light",
      isAppCallableTool: () => false,
      callTool: async () => ({ content: [], isError: true }),
      readResource: async () => ({ contents: [] }),
      confirmOpenLink: async () => false,
      openLink: () => undefined,
      suggestMessage: () => undefined,
      onSizeChanged: () => undefined,
      log: () => undefined,
      post: (message) => app.deliver(message),
      ...(negotiated ? { negotiated } : {}),
    },
    { input: {}, result: { content: [] } },
  );
  app = new ProtocolOnlyApp(host);
  return { app, host, store, notices, asked, document: bindings };
}

async function getDocument(app: ProtocolOnlyApp) {
  const reply = await app.request("orvlet/document/get", {});
  assert.equal(reply?.error, undefined, JSON.stringify(reply));
  return reply!.result as {
    path: string;
    revision: string;
    text?: string;
    omitted?: true;
    chars?: number;
  };
}

test("binding parsing: only a clean workspace-relative path binds", () => {
  const json = (path: unknown) => JSON.stringify({ orvletDocument: { path } });
  assert.equal(parseMcpAppDocumentBinding(json("notes/checklist.md")), "notes/checklist.md");
  assert.equal(parseMcpAppDocumentBinding(json("../secret.md")), null);
  assert.equal(parseMcpAppDocumentBinding(json("/etc/passwd")), null);
  assert.equal(parseMcpAppDocumentBinding(json("a/../../b.md")), null);
  assert.equal(parseMcpAppDocumentBinding(json("https://example.com/x")), null);
  assert.equal(parseMcpAppDocumentBinding(JSON.stringify({})), null);
  assert.equal(parseMcpAppDocumentBinding(undefined), null);
  assert.equal(normalizeDocumentPath("a//b.md"), null);
});

test("announced only when bound; snapshot returns path, revision and text", async () => {
  const { app, document } = harness();
  await app.initialize();
  const coedit = app.coedit();
  assert.ok(coedit, "the bound app sees the extension");
  assert.equal(coedit.path, DOC_PATH);
  const doc = await getDocument(app);
  assert.equal(doc.path, DOC_PATH);
  assert.equal(doc.text, document!.text);
  assert.equal(doc.revision, sha256(document!.text));
  assert.match(
    describeMcpAppNegotiatedCapabilities({
      modelContext: true,
      instanceState: true,
      fullscreen: true,
      downloadFile: false,
      documentPath: DOC_PATH,
    }),
    /nothing changes without your approval/,
  );
});

test("an approved targeted edit by stable id changes only its line", async () => {
  const { app, document, asked } = harness();
  await app.initialize();
  const before = await getDocument(app);
  const reply = await app.request("orvlet/document/propose-edit", {
    baseRevision: before.revision,
    edits: [{ id: "item-milk", oldText: "- [ ] milk", newText: "- [x] milk" }],
  });
  assert.equal(reply?.error, undefined, JSON.stringify(reply));
  assert.equal(
    document!.text,
    "# List\n- [x] milk\n- [ ] eggs\n",
    "the rest of the document is byte-identical",
  );
  assert.equal(document!.writes, 1);
  assert.equal((reply!.result as { revision: string }).revision, sha256(document!.text));
  assert.equal(asked.length, 1);
  assert.match(asked[0]!.title, /checklist\.md/);
  assert.match(asked[0]!.description, /item-milk/);
});

test("a declined proposal writes nothing", async () => {
  const { app, document, notices } = harness({ confirm: async () => "declined" });
  await app.initialize();
  const before = await getDocument(app);
  const reply = await app.request("orvlet/document/propose-edit", {
    baseRevision: before.revision,
    edits: [{ id: "item-milk", oldText: "- [ ] milk", newText: "- [x] milk" }],
  });
  assert.deepEqual(reply?.result, { isError: true });
  assert.equal(document!.writes, 0);
  assert.match(notices.join("\n"), /declined/);
});

test("a busy prompt asks nothing and writes nothing", async () => {
  const { app, document, notices } = harness({ confirm: async () => "busy" });
  await app.initialize();
  const before = await getDocument(app);
  const reply = await app.request("orvlet/document/propose-edit", {
    baseRevision: before.revision,
    edits: [{ id: "item-milk", oldText: "- [ ] milk", newText: "- [x] milk" }],
  });
  assert.deepEqual(reply?.result, { isError: true });
  assert.equal(document!.writes, 0);
  assert.match(notices.join("\n"), /another Orvlet prompt was open/);
});

test("a stale base is refused before anything is asked", async () => {
  const { app, document, asked } = harness();
  await app.initialize();
  const before = await getDocument(app);
  document!.text += "- [ ] bread\n"; // the user edited the file meanwhile
  const reply = await app.request("orvlet/document/propose-edit", {
    baseRevision: before.revision,
    edits: [{ id: "item-milk", oldText: "- [ ] milk", newText: "- [x] milk" }],
  });
  assert.equal(reply?.error?.code, MCP_APP_ERRORS.denied);
  assert.equal(asked.length, 0);
  assert.equal(document!.writes, 0);
});

test("a document changed between approval and write is never overwritten", async () => {
  const document = new FakeDocument("# List\n- [ ] milk\n");
  const original = document.source();
  document.source = () => ({
    ...original,
    write: async () => ({ status: "changed" as const }),
  });
  const { app, notices } = harness({ document });
  await app.initialize();
  const before = await getDocument(app);
  const reply = await app.request("orvlet/document/propose-edit", {
    baseRevision: before.revision,
    edits: [{ id: "item-milk", oldText: "- [ ] milk", newText: "- [x] milk" }],
  });
  assert.deepEqual(reply?.result, { isError: true });
  assert.match(notices.join("\n"), /nothing was overwritten/);
});

test("an ambiguous or missing anchor refuses the whole proposal atomically", async () => {
  const document = new FakeDocument("same\nsame\nunique\n");
  const { app, asked } = harness({ document });
  await app.initialize();
  const before = await getDocument(app);
  const ambiguous = await app.request("orvlet/document/propose-edit", {
    baseRevision: before.revision,
    edits: [
      { id: "good", oldText: "unique", newText: "changed" },
      { id: "bad", oldText: "same", newText: "changed" },
    ],
  });
  assert.equal(ambiguous?.error?.code, MCP_APP_ERRORS.invalidParams);
  assert.match(ambiguous!.error!.message, /"bad"/);
  assert.equal(document.text, "same\nsame\nunique\n", "the good edit was not half-applied");
  assert.equal(asked.length, 0);
  const missing = await app.request("orvlet/document/propose-edit", {
    baseRevision: before.revision,
    edits: [{ id: "gone", oldText: "not there", newText: "x" }],
  });
  assert.equal(missing?.error?.code, MCP_APP_ERRORS.invalidParams);
  const duplicateIds = await app.request("orvlet/document/propose-edit", {
    baseRevision: before.revision,
    edits: [
      { id: "dup", oldText: "unique", newText: "a" },
      { id: "dup", oldText: "same", newText: "b" },
    ],
  });
  assert.equal(duplicateIds?.error?.code, MCP_APP_ERRORS.invalidParams);
});

test("an oversized document is omitted and marked; ranges reread bounded slices only", async () => {
  const document = new FakeDocument("x".repeat(70_000));
  const { app } = harness({ document });
  await app.initialize();
  const doc = await getDocument(app);
  assert.equal(doc.omitted, true);
  assert.equal(doc.chars, 70_000);
  assert.equal(doc.text, undefined);
  const range = await app.request("orvlet/document/read-range", { offset: 69_990, length: 10 });
  assert.equal((range!.result as { text: string }).text, "x".repeat(10));
  const tooBig = await app.request("orvlet/document/read-range", { offset: 0, length: 20_000 });
  assert.equal(tooBig?.error?.code, MCP_APP_ERRORS.invalidParams);
  const pastEnd = await app.request("orvlet/document/read-range", { offset: 69_999, length: 2 });
  assert.equal(pastEnd?.error?.code, MCP_APP_ERRORS.invalidParams);
});

test("a second instance cannot read the first instance's document; unwired mounts stay unknown", async () => {
  const store = new McpAppInstanceStore(() => "m");
  const first = harness({ store });
  await first.app.initialize();
  assert.ok(first.app.coedit());
  const second = harness({
    store,
    document: null,
    appIdentity: identity({ toolCallId: "call-2", taskId: "task-2" }),
  });
  await second.app.initialize();
  assert.equal(second.app.coedit(), null, "no binding, no announcement");
  const refused = await second.app.request("orvlet/document/get", {});
  assert.equal(refused?.error?.code, MCP_APP_ERRORS.methodNotFound);
  const bare = harness({ stateful: false });
  await bare.app.initialize();
  assert.equal(bare.app.coedit(), null);
  const bareReply = await bare.app.request("orvlet/document/propose-edit", {
    baseRevision: "x",
    edits: [],
  });
  assert.equal(bareReply?.error?.code, MCP_APP_ERRORS.methodNotFound);
});

test("shared undo reverses an approved app edit and then a user save; redo walks forward", async () => {
  const { app, document, asked } = harness();
  await app.initialize();
  assert.equal(app.coedit()?.sharedUndo, true);
  assert.equal(app.coedit()?.export, true);
  const v1 = await getDocument(app);
  document!.userSave("# List\n- [ ] oat milk\n- [ ] eggs\n");
  const v2 = await getDocument(app);
  const applied = await app.request("orvlet/document/propose-edit", {
    baseRevision: v2.revision,
    edits: [{ id: "item-milk", oldText: "- [ ] oat milk", newText: "- [x] oat milk" }],
  });
  assert.equal(applied?.error, undefined);
  const v3 = await getDocument(app);

  const undoneAgent = await app.request("orvlet/document/undo", { baseRevision: v3.revision });
  assert.equal(undoneAgent?.error, undefined, JSON.stringify(undoneAgent));
  assert.equal(document!.text, "# List\n- [ ] oat milk\n- [ ] eggs\n", "the app edit is reversed");
  assert.match(asked.at(-1)!.title, /Undo the last change to notes\/checklist\.md\?/);

  const undoneUser = await app.request("orvlet/document/undo", { baseRevision: v2.revision });
  assert.equal(undoneUser?.error, undefined);
  assert.equal(document!.text, v1.text, "the user save is reversed by the next step");
  const after = await getDocument(app);
  assert.equal(after.text, v1.text, "the undo is visible on the app's next read");

  const nothing = await app.request("orvlet/document/undo", { baseRevision: after.revision });
  assert.deepEqual(nothing?.result, { isError: true }, "nothing left to undo is not an error reply shape change");

  const redone = await app.request("orvlet/document/redo", { baseRevision: after.revision });
  assert.equal(redone?.error, undefined);
  assert.equal(document!.text, "# List\n- [ ] oat milk\n- [ ] eggs\n");
});

test("a declined or stale undo writes nothing", async () => {
  const declined = harness({ confirm: async () => "declined" });
  await declined.app.initialize();
  declined.document!.userSave("changed by user\n");
  const current = await getDocument(declined.app);
  const writesBefore = declined.document!.writes;
  const reply = await declined.app.request("orvlet/document/undo", { baseRevision: current.revision });
  assert.deepEqual(reply?.result, { isError: true });
  assert.equal(declined.document!.writes, writesBefore);
  assert.equal(declined.document!.text, "changed by user\n");

  const stale = harness();
  await stale.app.initialize();
  const before = await getDocument(stale.app);
  stale.document!.userSave("newer\n");
  const staleReply = await stale.app.request("orvlet/document/undo", { baseRevision: before.revision });
  assert.equal(staleReply?.error?.code, MCP_APP_ERRORS.denied);
  assert.equal(stale.asked.length, 0, "a stale undo is refused before anything is asked");
  assert.equal(stale.document!.text, "newer\n");
});

test("export copies to a fresh path; a target changed while asking is never overwritten", async () => {
  const { app, document, asked } = harness({
    confirm: async (request) => {
      // An external edit lands on the observed target while the approval is open.
      if (request.title.startsWith("Export ") && documentRef.exports.has("notes/copy.md")) {
        documentRef.exports.set("notes/copy.md", "external edit\n");
      }
      return "allowed";
    },
  });
  const documentRef = document!;
  await app.initialize();
  const before = await getDocument(app);
  const fresh = await app.request("orvlet/document/export", {
    baseRevision: before.revision,
    targetPath: "notes/copy.md",
  });
  assert.equal(fresh?.error, undefined, JSON.stringify(fresh));
  assert.deepEqual(fresh?.result, { revision: before.revision, targetPath: "notes/copy.md" });
  assert.equal(documentRef.exports.get("notes/copy.md"), documentRef.text);
  assert.match(asked.at(-1)!.title, /Export notes\/checklist\.md to notes\/copy\.md\?/);

  const refused = await app.request("orvlet/document/export", {
    baseRevision: before.revision,
    targetPath: "notes/copy.md",
  });
  assert.deepEqual(refused?.result, { isError: true });
  assert.equal(documentRef.exports.get("notes/copy.md"), "external edit\n", "the changed target kept its bytes");

  const escaping = await app.request("orvlet/document/export", {
    baseRevision: before.revision,
    targetPath: "../outside.md",
  });
  assert.equal(escaping?.error?.code, MCP_APP_ERRORS.invalidParams);
  const ontoItself = await app.request("orvlet/document/export", {
    baseRevision: before.revision,
    targetPath: DOC_PATH,
  });
  assert.equal(ontoItself?.error?.code, MCP_APP_ERRORS.invalidParams);
});

test("after teardown the mount is stale: reads and proposals are dropped", async () => {
  const { app, host, document } = harness();
  await app.initialize();
  const before = await getDocument(app);
  host.teardown("tab closed");
  const reply = await app.request("orvlet/document/propose-edit", {
    baseRevision: before.revision,
    edits: [{ id: "item-milk", oldText: "- [ ] milk", newText: "- [x] milk" }],
  });
  assert.equal(reply, undefined, "a torn-down bridge answers nothing");
  assert.equal(document!.writes, 0);
});
