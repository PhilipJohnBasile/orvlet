import assert from "node:assert/strict";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";
import type { IKnowledgeService } from "@orvlet/services";
import type { KnowledgeInspectionResponse, KnowledgeWorkspaceRef } from "@orvlet/shared";

test("inspection hook rejects late pages and events invalidate an in-flight snapshot", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const names = ["window", "document", "navigator", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : (dom.window as unknown as Record<string, unknown>)[name],
    });
  const { createRoot } = await import("react-dom/client");
  const { useKnowledgeInspection } =
    await import("../src/settings/knowledge/useKnowledgeInspection.js");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const pending: Array<(value: KnowledgeInspectionResponse) => void> = [];
  let event: (event: { collectionId?: string; kind: "updated" }) => void = () => {};
  let disposed = 0;
  const service = {
    inspect: () => new Promise<KnowledgeInspectionResponse>((resolve) => pending.push(resolve)),
    onDidChangeCollections: (callback: typeof event) => {
      event = callback;
      return {
        dispose: () => {
          disposed += 1;
        },
      };
    },
  } as unknown as IKnowledgeService;
  let current: ReturnType<typeof useKnowledgeInspection>;
  function Consumer({ workspace = null }: { workspace?: KnowledgeWorkspaceRef | null }) {
    current = useKnowledgeInspection(service, "kc_12345678", workspace);
    return createElement("p", null, current.reply?.status ?? current.error ?? "pending");
  }
  const ready = (name: string): KnowledgeInspectionResponse => ({
    status: "files",
    collectionId: "kc_12345678",
    collectionName: name,
    revision: "a".repeat(64),
    indexedAt: 1,
    chunkingVersion: 1,
    offset: 0,
    total: 0,
    nextOffset: null,
    files: [],
  });
  try {
    await act(async () => root.render(createElement(Consumer)));
    await act(async () => current!.refresh());
    assert.equal(pending.length, 2);
    await act(async () => pending[1]!(ready("Fresh")));
    await act(async () => pending[0]!(ready("Late")));
    assert.equal(current!.reply?.status === "files" && current!.reply.collectionName, "Fresh");
    await act(async () => current!.navigate({ offset: 20 }));
    await act(async () => event({ collectionId: "kc_12345678", kind: "updated" }));
    await act(async () => pending[2]!(ready("Stale result")));
    assert.equal(current!.reply?.status, "stale");
    await act(async () => current!.refresh());
    await act(async () => pending[3]!({ invalid: true } as never));
    assert.ok(current!.error);
    assert.equal(current!.reply, null);
    await act(async () => current!.refresh());
    // The production inspector is keyed by collection and the complete workspace identity.
    await act(async () =>
      root.render(
        createElement(Consumer, {
          key: "other-workspace",
          workspace: { workspacePath: "/same", workspaceIdentity: "other" },
        }),
      ),
    );
    await act(async () => pending[4]!(ready("Previous workspace")));
    assert.equal(current!.reply, null);
    await act(async () => pending[5]!(ready("New workspace")));
    assert.equal(
      current!.reply?.status === "files" && current!.reply.collectionName,
      "New workspace",
    );
    await act(async () => current!.refresh());
    await act(async () => root.unmount());
    await act(async () => pending[6]!(ready("After close")));
    assert.equal(disposed, 2);
  } finally {
    dom.window.close();
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
