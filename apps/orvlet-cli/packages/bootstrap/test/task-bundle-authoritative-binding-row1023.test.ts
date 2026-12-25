// Row 1023: real persisted message/part materialization, no provider/model/native process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import {
  SqliteSessionStore,
  auditKeyId,
  setAuditSigningKeyProvider,
} from "@orvlet/adapters/storage";
import { EventReducer } from "@orvlet/contracts";
import {
  buildTaskBundle,
  collectTaskBundleEntries,
  taskBundleTranscriptDiffHash,
  parseTaskBundle,
} from "@orvlet/shared/task-bundle";
import { createConversationV4Gateway } from "../src/orvlet-protocol/v4-bridge.ts";
import { signTaskBundleReceiptOp } from "../src/orvlet-protocol/audit-log.ts";
import type { OrvletProtocolAgentServerContext } from "../src/orvlet-protocol/server-types.ts";
import { runAuditCommand } from "../../cli/src/audit-command.ts";
import { buildSignedTaskBundleFromRows } from "../../../../../packages/ui/src/lib/taskBundleExport.ts";
import { verifyTaskBundleReceiptFile } from "../src/audit-log-cli.ts";

const sessionId = "row1023-saved-task";
async function fixture(options: { hardware?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row1023-authority-"));
  const dbPath = join(dir, "session.sqlite");
  const workspace = { workspacePath: join(dir, "project"), workspaceKey: join(dir, "project") };
  // `hardware`: the Host holds a Secure Enclave P-256 key (a software P-256 key stands in) and signs
  // each digest itself (specs/audit-log-secure-enclave-v153.md).
  const pair = options.hardware ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("ed25519");
  const privateKeyDer = new Uint8Array(pair.privateKey.export({ format: "der", type: "pkcs8" }));
  const publicKeyDer = new Uint8Array(pair.publicKey.export({ format: "der", type: "spki" }));
  const keyId = auditKeyId(publicKeyDer);
  const hostSign = async (hash: Uint8Array) => sign("sha256", Buffer.from(hash), pair.privateKey);
  setAuditSigningKeyProvider(async () =>
    options.hardware
      ? { backend: "secure-enclave-p256", keyId, publicKeyDer, sign: hostSign }
      : { keyId, privateKeyDer });
  let store = await SqliteSessionStore.openStartup({ dbPath });
  await store.createSession({
    id: sessionId,
    projectID: "row1023-project",
    slug: "saved",
    directory: workspace.workspacePath,
    title: "Saved receipt task",
    version: "test",
    taskType: "interactive",
  } as never);
  const at = 1_000;
  await store.saveMessage({
    id: "message-user",
    sessionID: sessionId,
    role: "user",
    time: { created: at },
    metadata: { anchor: { turnId: "turn-saved", origin: "realUser" } },
  } as never);
  await store.savePart({
    id: "part-user",
    messageID: "message-user",
    sessionID: sessionId,
    type: "text",
    text: "Review saved task",
    time: { start: at, end: at },
  } as never);
  await store.saveMessage({
    id: "message-assistant",
    sessionID: sessionId,
    role: "assistant",
    parentID: "message-user",
    modelID: "unused",
    providerID: "unused",
    mode: "edit",
    path: { cwd: workspace.workspacePath, root: workspace.workspacePath },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    finish: "stop",
    time: { created: at + 1, completed: at + 3 },
  } as never);
  await store.savePart({
    id: "part-assistant",
    messageID: "message-assistant",
    sessionID: sessionId,
    type: "text",
    text: "Saved review complete.",
    time: { start: at + 1, end: at + 2 },
  } as never);
  await store.savePart({
    id: "part-tool",
    messageID: "message-assistant",
    sessionID: sessionId,
    type: "tool",
    tool: "Edit",
    callID: "edit-saved",
    state: {
      status: "completed",
      input: { file_path: join(workspace.workspacePath, "src/example.ts") },
      output: "Edited",
      title: "Edit file",
      metadata: {},
      time: { start: at + 2, end: at + 3 },
    },
  } as never);
  await store.appendAuditEntry({
    time: at + 3,
    sessionId,
    kind: "execution",
    toolName: "Edit",
    toolCallId: "edit-saved",
    outcome: "completed",
  });
  store.close();
  // The exact stored task survives close/reopen; an empty live event store cannot supply its text.
  store = await SqliteSessionStore.openStartup({ dbPath });
  let keyRequests = 0;
  let duringKey: (() => Promise<void> | void) | undefined;
  const projection = new EventReducer().reduce([]);
  const warnings: unknown[] = [];
  const record = {
    workspace,
    historyPersistence: "save-all",
    persistence: "immediate",
    memoryEnabled: false,
    stateRevision: 0,
    createdAt: at,
    updatedAt: at + 3,
    eventStore: { getEvents: async () => [], getLatestSequenceNumber: async () => 0 },
    app: {
      sessionId,
      getMode: () => "edit",
      listModels: () => [],
      readTarget: async () => null,
      readToolResultArtifact: async () => {
        throw new Error("No artifacts in this fixture");
      },
      runtime: {
        getSessionModelSelection: () => undefined,
        getPlanEnabled: () => false,
        getProjection: async () => projection,
        getPendingTurnBriefIds: () => new Set<string>(),
      },
    },
  };
  const context = {
    deps: { sessionStore: store, env: { HOME: dir, ORVLET_CLI_STORAGE_ROOT: join(dir, "cli") } },
    sessions: new Map([[sessionId, record]]),
    notify: () => {},
    appRuntimePreferences: {
      askUserQuestionAutoResolutionEnabled: false,
      modelIoFullRetentionEnabled: false,
      dynamicWorkflowEnabled: false,
    },
    logger: { warn: (...args: unknown[]) => warnings.push(args), debug: () => {}, info: () => {} },
    requestClient: async (method: string, params: { hash?: string }) => {
      if (method === "interaction/signAuditHash") {
        await duringKey?.();
        return { ok: true, signature: Buffer.from(await hostSign(Buffer.from(params.hash!, "hex"))).toString("base64") };
      }
      keyRequests++;
      if (!options.hardware) await duringKey?.();
      return options.hardware
        ? { ok: true, backend: "secure-enclave-p256", keyId, publicKey: Buffer.from(publicKeyDer).toString("base64") }
        : { ok: true, keyId, privateKey: Buffer.from(privateKeyDer).toString("base64") };
    },
  } as unknown as OrvletProtocolAgentServerContext;
  context.v4Gateway = createConversationV4Gateway(context);
  const range = await context.v4Gateway.rowsRange({
    sessionId,
    limit: 200,
    clientMode: "desktop-continuous",
  });
  assert.equal(range.hasMore, false);
  assert.ok(
    range.rows.some((row) => row.kind === "assistantText" && row.text === "Saved review complete."),
    JSON.stringify({ range, warnings }),
  );
  const bundle = buildTaskBundle({
    title: "Saved receipt task",
    exportedAt: new Date(0),
    workspaceRoot: workspace.workspacePath,
    entries: collectTaskBundleEntries(range.rows),
  });
  assert.equal(bundle.fileChanges[0]?.path, "src/example.ts");
  const transcriptDiffHash = await taskBundleTranscriptDiffHash(bundle);
  return {
    dir,
    store,
    context,
    record,
    workspace,
    bundle,
    rows: range.rows,
    transcriptDiffHash,
    publicKeyDer,
    keyRequests: () => keyRequests,
    setDuringKey: (fn: typeof duringKey) => {
      duringKey = fn;
    },
    close: async () => {
      context.v4Gateway?.dispose();
      store.close();
      setAuditSigningKeyProvider(undefined);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("cold real SQLite task exports a receipt and actual offline CLI accepts only the pinned intact bundle", async () => {
  const f = await fixture();
  try {
    const exported = await buildSignedTaskBundleFromRows(f.rows, {
      title: "Saved receipt task",
      exportedAt: new Date(0),
      workspaceRoot: f.workspace.workspacePath,
      workspacePath: f.workspace.workspacePath,
      sessionId,
      isCurrent: () => true,
      service: {
        signTaskBundleReceipt: async (params) =>
          signTaskBundleReceiptOp(f.context, {
            workspace: f.workspace,
            sessionId: params.sessionId,
            transcriptDiffHash: params.transcriptDiffHash,
          }),
      },
    });
    assert.ok(exported);
    const bundle = JSON.parse(exported) as typeof f.bundle & {
      receipt: import("@orvlet/shared/task-bundle").TaskBundleReceipt;
    };
    const { receipt } = bundle;
    const path = join(f.dir, "saved.orvlet-task.json");
    await writeFile(path, exported);
    const cli = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "apps/orvlet-cli/packages/cli/src/main.ts",
        "audit",
        "verify",
        "--bundle",
        path,
        "--public-key",
        Buffer.from(f.publicKeyDer).toString("base64"),
      ],
      {
        cwd: process.cwd(),
        env: {
          HOME: f.dir,
          PATH: process.env.PATH,
          TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH,
          ORVLET_CLI_STORAGE_ROOT: join(f.dir, "cli"),
        },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    assert.equal(cli.status, 0, `${cli.error ?? ""}\n${cli.stderr}\n${cli.stdout}`);
    assert.match(cli.stdout, /task bundle verifies/u);
    const seen: string[] = [];
    const output = new Writable({
      write(chunk, _encoding, done) {
        seen.push(chunk.toString());
        done();
      },
    });
    assert.equal(
      await runAuditCommand({
        argv: [
          "verify",
          "--bundle",
          path,
          "--public-key",
          Buffer.from(f.publicKeyDer).toString("base64"),
        ],
        stdout: output,
        stderr: output,
        cwd: f.dir,
        env: {},
      }),
      0,
      seen.join(""),
    );
    assert.match(seen.join(""), /task bundle verifies/u);
    assert.equal(
      await runAuditCommand({
        argv: ["verify", "--bundle", path],
        stdout: output,
        stderr: output,
        cwd: f.dir,
        env: {},
      }),
      2,
    );
    for (const change of [
      { ...bundle, entries: [{ kind: "assistant", text: "Forged" }] },
      {
        ...bundle,
        fileChanges: [{ path: "forged.ts", additions: 99, deletions: 0, toolCalls: 1 }],
      },
      { ...bundle, receipt: { ...receipt, sessionHash: "a".repeat(64) } },
      {
        ...bundle,
        receipt: {
          ...receipt,
          auditExcerpt: [{ ...receipt.auditExcerpt[0], hash: "b".repeat(64) }],
        },
      },
    ]) {
      await writeFile(path, JSON.stringify(change));
      assert.equal(
        (await verifyTaskBundleReceiptFile({ bundlePath: path, publicKeyDer: f.publicKeyDer })).ok,
        false,
      );
    }
    assert.equal(
      parseTaskBundle(f.bundle).ok,
      true,
      "unsigned legacy bundle remains inert and parseable",
    );
  } finally {
    await f.close();
  }
});

test("forged caller digest is rejected before any Host signing-key request", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      signTaskBundleReceiptOp(f.context, {
        workspace: f.workspace,
        sessionId,
        transcriptDiffHash: await taskBundleTranscriptDiffHash({
          ...f.bundle,
          entries: [{ kind: "user", text: "Forged source" }],
        }),
      }),
      /do not match the saved task/u,
    );
    assert.equal(f.keyRequests(), 0);
  } finally {
    await f.close();
  }
});

test("same path with a different remote identity cannot borrow the local task signer", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      signTaskBundleReceiptOp(f.context, {
        workspace: {
          ...f.workspace,
          workspaceIdentity: "remote:other",
          remoteSessionId: "remote-session",
        },
        sessionId,
        transcriptDiffHash: f.transcriptDiffHash,
      }),
      /active and settled in this workspace/u,
    );
    assert.equal(f.keyRequests(), 0);
  } finally {
    await f.close();
  }
});

test("persisted transcript mutation during the Host key wait refuses the signature", async () => {
  const f = await fixture();
  try {
    f.setDuringKey(async () => {
      await f.store.savePart({
        id: "part-assistant",
        messageID: "message-assistant",
        sessionID: sessionId,
        type: "text",
        text: "Replaced after preview",
        time: { start: 1001, end: 1002 },
      } as never);
    });
    await assert.rejects(
      signTaskBundleReceiptOp(f.context, {
        workspace: f.workspace,
        sessionId,
        transcriptDiffHash: f.transcriptDiffHash,
      }),
      /changed before signing/u,
    );
  } finally {
    await f.close();
  }
});

test("session replacement during the Host key wait cannot sign for the former owner", async () => {
  const f = await fixture();
  try {
    f.setDuringKey(() => {
      f.context.sessions.set(sessionId, { ...f.record } as never);
    });
    await assert.rejects(
      signTaskBundleReceiptOp(f.context, {
        workspace: f.workspace,
        sessionId,
        transcriptDiffHash: f.transcriptDiffHash,
      }),
      /changed before signing/u,
    );
  } finally {
    await f.close();
  }
});

test("missing Host signer and unsigned session audit state fail closed", async () => {
  const f = await fixture();
  try {
    const original = f.context.requestClient;
    f.context.requestClient = async () => {
      throw new Error("Closed private signer pipe");
    };
    await assert.rejects(
      signTaskBundleReceiptOp(f.context, {
        workspace: f.workspace,
        sessionId,
        transcriptDiffHash: f.transcriptDiffHash,
      }),
      /audit signer is unavailable/u,
    );
    f.context.requestClient = original;
    setAuditSigningKeyProvider(undefined);
    await f.store.appendAuditEntry({
      time: 1004,
      sessionId,
      kind: "execution",
      toolName: "Edit",
      toolCallId: "unsigned",
      outcome: "completed",
    });
    await assert.rejects(
      signTaskBundleReceiptOp(f.context, {
        workspace: f.workspace,
        sessionId,
        transcriptDiffHash: f.transcriptDiffHash,
      }),
      /stored audit log does not verify/u,
    );
  } finally {
    await f.close();
  }
});

test("changed projection revision after the Host key wait refuses the signature", async () => {
  const f = await fixture();
  try {
    f.setDuringKey(() => {
      const gateway = f.context.v4Gateway!;
      const original = gateway.rowsRange.bind(gateway);
      gateway.rowsRange = async (params) => {
        const result = await original(params);
        return { ...result, atRevision: result.atRevision + 1 };
      };
    });
    await assert.rejects(
      signTaskBundleReceiptOp(f.context, {
        workspace: f.workspace,
        sessionId,
        transcriptDiffHash: f.transcriptDiffHash,
      }),
      /changed before signing/u,
    );
  } finally {
    await f.close();
  }
});

test("malformed receipt request is rejected before requesting a key", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      signTaskBundleReceiptOp(f.context, {
        workspace: f.workspace,
        sessionId,
        transcriptDiffHash: "not-a-digest",
        unsignedFallback: true,
      }),
      /Invalid params/u,
    );
    assert.equal(f.keyRequests(), 0);
  } finally {
    await f.close();
  }
});

test("persisted workspace replacement during the Host key wait refuses the signature", async () => {
  const f = await fixture();
  try {
    f.setDuringKey(async () => {
      await f.store.updateSession({
        id: sessionId as never,
        directory: join(f.dir, "another-workspace"),
      });
    });
    await assert.rejects(
      signTaskBundleReceiptOp(f.context, {
        workspace: f.workspace,
        sessionId,
        transcriptDiffHash: f.transcriptDiffHash,
      }),
      /owner changed before signing/u,
    );
  } finally {
    await f.close();
  }
});

test("production projection reset during the final persisted read refuses a stale receipt", async () => {
  const f = await fixture();
  try {
    const gateway = f.context.v4Gateway!;
    const messages = f.store.messages.bind(f.store);
    let replaced = false;
    f.store.messages = async (params) => {
      const result = await messages(params);
      if (f.keyRequests() > 0 && !replaced) {
        replaced = true;
        const before = await gateway.rowsRange({
          sessionId,
          limit: 1,
          clientMode: "desktop-continuous",
        });
        gateway.disposeSession(sessionId);
        const after = await gateway.rowsRange({
          sessionId,
          limit: 1,
          clientMode: "desktop-continuous",
        });
        const stamp = (value: typeof before) => [value.atLogEpoch, value.atSeq, value.atRevision];
        assert.notDeepEqual(
          stamp(after),
          stamp(before),
          "actual production projection epoch must change",
        );
      }
      return result;
    };
    await assert.rejects(
      signTaskBundleReceiptOp(f.context, {
        workspace: f.workspace,
        sessionId,
        transcriptDiffHash: f.transcriptDiffHash,
      }),
      /changed before signing/u,
    );
    assert.equal(
      replaced,
      true,
      "production publisher reset occurred inside the last persisted read",
    );
  } finally {
    await f.close();
  }
});

test("a Secure Enclave P-256 Host key signs the receipt and the offline CLI verifies it", async () => {
  const f = await fixture({ hardware: true });
  try {
    const receipt = await signTaskBundleReceiptOp(f.context, {
      workspace: f.workspace,
      sessionId,
      transcriptDiffHash: f.transcriptDiffHash,
    });
    assert.equal(receipt.algorithm, "ecdsa-p256-sha256");
    assert.equal(Buffer.from(receipt.signature, "base64")[0], 0x30, "DER ECDSA signature");
    assert.equal(Buffer.from(receipt.auditExcerpt[0]!.signature, "base64")[0], 0x30);
    const path = join(f.dir, "p256.orvlet-task.json");
    await writeFile(path, JSON.stringify({ ...f.bundle, receipt }));
    const verified = await verifyTaskBundleReceiptFile({ bundlePath: path, publicKeyDer: f.publicKeyDer });
    assert.equal(verified.ok, true, JSON.stringify(verified));
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "der", type: "spki" });
    assert.equal((await verifyTaskBundleReceiptFile({ bundlePath: path, publicKeyDer: other })).ok, false);
    // A receipt relabelled as Ed25519 does not verify with the P-256 key.
    await writeFile(path, JSON.stringify({ ...f.bundle, receipt: { ...receipt, algorithm: "ed25519" } }));
    assert.equal((await verifyTaskBundleReceiptFile({ bundlePath: path, publicKeyDer: f.publicKeyDer })).ok, false);
  } finally {
    await f.close();
  }
});

test("a transcript change while the Host's Secure Enclave signs refuses the receipt", async () => {
  const f = await fixture({ hardware: true });
  try {
    f.setDuringKey(async () => {
      await f.store.savePart({
        id: "part-late",
        messageID: "message-assistant",
        sessionID: sessionId,
        type: "text",
        text: "Changed while signing.",
        time: { start: 1_010, end: 1_011 },
      } as never);
    });
    await assert.rejects(
      signTaskBundleReceiptOp(f.context, { workspace: f.workspace, sessionId, transcriptDiffHash: f.transcriptDiffHash }),
      /changed before signing|changed while preparing/u,
    );
  } finally {
    await f.close();
  }
});
