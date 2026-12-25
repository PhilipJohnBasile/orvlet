// Specs tree (specs/spec-graph.md, "Specs tree"): the read-only pane drawn from a fake hook result,
// and the hook against a fake service. Run with: cd packages/ui && pnpm exec tsx --test test/specsTreeView.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ISpecGraphService } from "@orvlet/services";
import type { SpecGraphNodeView, SpecGraphResult, SpecGraphView } from "@orvlet/shared/spec-graph-view";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SpecsTreeView } from "../src/specs-tree/SpecsTreeView.js";
import { useSpecGraph, type SpecGraphLoadState } from "../src/specs-tree/useSpecGraph.js";

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

const node = (id: string, extra: Partial<SpecGraphNodeView> = {}): SpecGraphNodeView => ({
  id,
  type: "module-design",
  title: id.toUpperCase(),
  path: `docs/${id}.md`,
  implicit: false,
  problems: [],
  ...extra,
});

const view: SpecGraphView = {
  nodes: [
    node("root", { type: "architecture-design", title: "Root" }),
    node("child", { title: "Child", parent: "root", problems: [{ kind: "dangling-link", detail: "references ghost" }] }),
    node("grand", { title: "Grandchild", parent: "child" }),
    node("auto-commit", { type: "spec", title: "Auto commit", implicit: true, path: "specs/auto-commit.md" }),
    node("loop-a", { title: "Loop A", parent: "loop-b", problems: [{ kind: "parent-cycle", detail: "loop-a -> loop-b" }] }),
    node("loop-b", { title: "Loop B", parent: "loop-a", problems: [{ kind: "parent-cycle", detail: "loop-a -> loop-b" }] }),
  ],
  nodeCount: 6,
  implicitCount: 1,
  counts: { danglingLinks: 1, duplicateIds: 0, parentCycles: 1 },
  truncated: false,
};

const ready = (result: SpecGraphResult): SpecGraphLoadState => ({ status: "ready", result });

function mount(element: React.ReactElement) {
  const document = testDom.window.document;
  const container = document.createElement("div");
  document.getElementById("root")!.appendChild(container);
  const root = createRoot(container);
  const render = (next: React.ReactElement) => act(async () => root.render(<OrvletIntlProvider>{next}</OrvletIntlProvider>));
  return { container, render, unmount: () => act(async () => root.unmount()), first: render(element) };
}

const rowsOf = (container: HTMLElement) => [...container.querySelectorAll('[data-testid="specs-row"]')].map((row) => row.getAttribute("data-spec-id"));
const q = (container: HTMLElement, selector: string) => container.querySelector(selector) as HTMLElement | null;

test("the tree shows roots first, expands children on demand and marks types, implicit nodes and problems", async () => {
  const opened: string[] = [];
  const m = mount(<></>);
  await m.first;
  await m.render(<SpecsTreeView state={ready({ state: "ready", view })} onReload={() => undefined} onOpenFile={(path) => opened.push(path)} />);
  const { container } = m;
  assert.deepEqual(rowsOf(container), ["auto-commit", "root", "loop-a"], "roots first; a parent cycle is surfaced once so nothing is hidden");
  assert.match(q(container, '[data-testid="specs-summary"]')!.textContent!, /6 specs, 1 without frontmatter/u);
  assert.match(q(container, '[data-testid="specs-problem-summary"]')!.textContent!, /1 dangling, 0 duplicate, 1 cycle/u);

  const rootRow = q(container, '[data-spec-id="root"]')!;
  await act(async () => (rootRow.querySelector('[data-testid="specs-toggle"]') as HTMLElement).click());
  assert.deepEqual(rowsOf(container), ["auto-commit", "root", "child", "loop-a"]);
  await act(async () => (q(container, '[data-spec-id="child"]')!.querySelector('[data-testid="specs-toggle"]') as HTMLElement).click());
  assert.deepEqual(rowsOf(container), ["auto-commit", "root", "child", "grand", "loop-a"]);
  assert.equal(q(container, '[data-spec-id="grand"]')!.getAttribute("aria-level"), "3");
  await act(async () => (q(container, '[data-spec-id="root"]')!.querySelector('[data-testid="specs-toggle"]') as HTMLElement).click());
  assert.deepEqual(rowsOf(container), ["auto-commit", "root", "loop-a"], "collapsing hides the subtree");

  assert.ok(q(container, '[data-spec-id="auto-commit"] [data-testid="specs-implicit"]'), "implicit marker");
  assert.equal(q(container, '[data-spec-id="root"] [data-testid="specs-implicit"]'), null);
  assert.equal(q(container, '[data-spec-id="root"] [data-testid="specs-type"]')!.textContent, "architecture-design");
  assert.equal(q(container, '[data-spec-id="loop-a"] [data-problem="parent-cycle"]')!.textContent, "Parent cycle");

  await act(async () => (q(container, '[data-spec-id="loop-a"] [data-testid="specs-toggle"]') as HTMLElement).click());
  assert.deepEqual(rowsOf(container), ["auto-commit", "root", "loop-a", "loop-b"], "the other cycle member opens under the first, which is not repeated");
  await act(async () => (q(container, '[data-spec-id="auto-commit"] [data-testid="specs-open"]') as HTMLElement).click());
  assert.deepEqual(opened, ["specs/auto-commit.md"]);
  await m.unmount();
});

test("a dangling-link badge and the filter work on the flat match list", async () => {
  const m = mount(<></>);
  await m.first;
  await m.render(<SpecsTreeView state={ready({ state: "ready", view })} onReload={() => undefined} onOpenFile={() => undefined} />);
  const { container } = m;
  const filter = q(container, '[data-testid="specs-filter"]') as HTMLInputElement;
  const view_ = testDom.window;
  await act(async () => {
    Object.getOwnPropertyDescriptor(view_.HTMLInputElement.prototype, "value")!.set!.call(filter, "grandchild");
    filter.dispatchEvent(new view_.Event("input", { bubbles: true }));
  });
  assert.deepEqual(rowsOf(container), ["grand"]);
  await act(async () => {
    Object.getOwnPropertyDescriptor(view_.HTMLInputElement.prototype, "value")!.set!.call(filter, "child");
    filter.dispatchEvent(new view_.Event("input", { bubbles: true }));
  });
  assert.deepEqual(rowsOf(container), ["child", "grand"]);
  assert.equal(q(container, '[data-spec-id="child"] [data-problem="dangling-link"]')!.textContent, "Dangling link");
  assert.equal(q(container, '[data-spec-id="child"] [data-problem="dangling-link"]')!.getAttribute("title"), "references ghost");
  await act(async () => {
    Object.getOwnPropertyDescriptor(view_.HTMLInputElement.prototype, "value")!.set!.call(filter, "zzz");
    filter.dispatchEvent(new view_.Event("input", { bubbles: true }));
  });
  assert.match(q(container, '[data-testid="specs-no-matches"]')!.textContent!, /No spec matches/u);
  await m.unmount();
});

test("loading, empty, unavailable, remote, unsupported and error states say what they are and nothing else", async () => {
  const m = mount(<></>);
  await m.first;
  const show = async (props: Partial<React.ComponentProps<typeof SpecsTreeView>>) =>
    m.render(<SpecsTreeView state={{ status: "loading" }} onReload={() => undefined} onOpenFile={() => undefined} {...props} />);
  await show({});
  assert.match(q(m.container, '[data-testid="specs-message"]')!.textContent!, /Reading specs/u);
  assert.equal(q(m.container, '[data-testid="specs-tree"]'), null);
  await show({ state: ready({ state: "ready", view: { ...view, nodes: [], nodeCount: 0, implicitCount: 0, counts: { danglingLinks: 0, duplicateIds: 0, parentCycles: 0 } } }) });
  assert.match(q(m.container, '[data-testid="specs-empty"]')!.textContent!, /No specs were found/u);
  assert.match(q(m.container, '[data-testid="specs-problem-summary"]')!.textContent!, /No dangling links/u);
  await show({ state: ready({ state: "unavailable", reason: "no-workspace", message: "x" }) });
  assert.match(q(m.container, '[data-testid="specs-message"]')!.textContent!, /Open a project folder/u);
  await show({ state: ready({ state: "unavailable", reason: "remote", message: "x" }) });
  assert.match(q(m.container, '[data-testid="specs-message"]')!.textContent!, /remote projects are not shown/u);
  await show({ remote: true });
  assert.match(q(m.container, '[data-testid="specs-message"]')!.textContent!, /remote projects are not shown/u);
  assert.equal((q(m.container, '[data-testid="specs-refresh"]') as HTMLButtonElement).disabled, true);
  await show({ unsupported: true });
  assert.match(q(m.container, '[data-testid="specs-message"]')!.textContent!, /does not provide the spec graph/u);
  await show({ state: { status: "error", message: "boom" } });
  assert.match(q(m.container, '[data-testid="specs-message"]')!.textContent!, /could not be read/u);
  assert.equal(q(m.container, '[data-testid="specs-message"]')!.getAttribute("role"), "alert");
  let reloads = 0;
  await show({ state: ready({ state: "ready", view }), onReload: () => (reloads += 1) });
  await act(async () => (q(m.container, '[data-testid="specs-refresh"]') as HTMLElement).click());
  assert.equal(reloads, 1);
  await m.unmount();
});

test("useSpecGraph asks the service for the workspace, keeps the last answer and drops a late one", async () => {
  const requests: unknown[] = [];
  const pending: Array<(result: SpecGraphResult) => void> = [];
  const service: ISpecGraphService = {
    graph: (request) => {
      requests.push(request);
      return new Promise((resolve) => pending.push(resolve));
    },
  };
  let latest: SpecGraphLoadState = { status: "loading" };
  let reload = () => {};
  function Probe({ path }: { path: string }) {
    const hook = useSpecGraph(service, { workspacePath: path, workspaceIdentity: `id:${path}` });
    latest = hook.state;
    reload = hook.reload;
    return null;
  }
  const m = mount(<></>);
  await m.first;
  await m.render(<Probe path="/a" />);
  assert.deepEqual(requests, [{ workspace: { workspacePath: "/a", workspaceIdentity: "id:/a" } }]);
  assert.equal(latest.status, "loading");
  // The project changes before the first answer arrives: the late answer is dropped.
  await m.render(<Probe path="/b" />);
  await act(async () => pending[0]!({ state: "ready", view: { ...view, nodeCount: 99 } }));
  assert.equal(latest.status, "loading");
  await act(async () => pending[1]!({ state: "ready", view }));
  await settle();
  assert.equal(latest.status === "ready" && latest.result.state === "ready" && latest.result.view.nodeCount, 6);
  await act(async () => reload());
  assert.equal(requests.length, 3);
  await act(async () => pending[2]!({ state: "unavailable", reason: "failed", message: "x" }));
  assert.equal(latest.status === "ready" && latest.result.state, "unavailable");
  await m.unmount();
});
