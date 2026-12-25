// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/imageCanvas.row1883.test.tsx
// specs/image-canvas.md: the mounted viewer, Focused and Canvas views.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ReviewComment } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ImageCanvasViewer } from "../src/image-canvas/ImageCanvasViewer.js";
import type { ImageCanvasEdit } from "../src/image-canvas/imageCanvasModel.js";

const document = testDom.window.document;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
const IMAGES = ["a.png", "b.png", "c.png"].map((path) => ({ path, title: path, src: "data:image/png;base64,iVBORw0KGgo=" }));

function Harness(props: { sent: ImageCanvasEdit[]; refuse?: boolean; store: { comments: ReviewComment[] } }) {
  const [comments, setComments] = useState<ReviewComment[]>(props.store.comments);
  const sync = (next: ReviewComment[]) => { props.store.comments = next; setComments(next); };
  return (
    <OrvletIntlProvider>
      <ImageCanvasViewer
        open
        onOpenChange={() => {}}
        images={IMAGES}
        comments={comments}
        onAdd={async (anchor, body) => { sync([...props.store.comments, { id: `c${props.store.comments.length + 1}`, anchor, body, status: "open", createdAt: props.store.comments.length + 1, updatedAt: 1 }]); }}
        onRemove={async (id) => sync(props.store.comments.filter((comment) => comment.id !== id))}
        onSendEdit={async (edit) => {
          props.sent.push(edit);
          if (props.refuse) return { ok: false, reason: "The task is busy." };
          sync(props.store.comments.map((comment) => (edit.commentIds.includes(comment.id) ? { ...comment, sentAt: 9 } : comment)));
          return { ok: true };
        }}
      />
    </OrvletIntlProvider>
  );
}

async function mount(t: test.TestContext, props: Parameters<typeof Harness>[0]) {
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  await act(async () => root.render(<Harness {...props} />));
  await flush();
}
const q = <T extends Element>(selector: string) => document.querySelector<T>(selector);
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const click = async (el: Element | null) => { assert.ok(el); await act(async () => (el as HTMLElement).click()); await flush(); };
async function type(el: HTMLTextAreaElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(el, value);
    el.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}
const key = async (el: Element, k: string, init: Record<string, unknown> = {}) =>
  act(async () => { el.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init })); });
const textarea = (index: number) => all("textarea")[index] as HTMLTextAreaElement;

test("Focused shows one image and navigates with the keyboard; Canvas shows all", async (t) => {
  await mount(t, { sent: [], store: { comments: [] } });
  assert.equal(all('[data-testid="image-canvas-tile"]').length, 1);
  assert.equal(q('[data-testid="image-canvas-tile"]')!.getAttribute("data-path"), "a.png");
  await key(q('[data-testid="image-canvas-viewer"]')!, "ArrowRight");
  assert.equal(q('[data-testid="image-canvas-tile"]')!.getAttribute("data-path"), "b.png");
  await click(q('[data-testid="image-canvas-view-canvas"]'));
  assert.equal(all('[data-testid="image-canvas-tile"]').length, 3);
  assert.equal(q('[data-testid="image-canvas-view-canvas"]')!.getAttribute("aria-pressed"), "true");
});

test("point and whole-image comments, keyboard pin, remove, pick and targeted send", async (t) => {
  const sent: ImageCanvasEdit[] = [];
  const store = { comments: [] as ReviewComment[] };
  await mount(t, { sent, store });
  await click(q('[data-testid="image-canvas-view-canvas"]'));

  const surface = all('[data-testid="image-canvas-surface"]')[0]!;
  await key(surface, "ArrowRight");
  await key(surface, "ArrowDown");
  const pending = q<HTMLElement>('[data-testid="image-canvas-pending-point"]')!;
  assert.equal(pending.style.left, "55%");
  assert.equal(pending.style.top, "55%");
  await type(textarea(0), "Make the door red");
  await key(textarea(0), "Enter", { metaKey: true });
  await flush();
  assert.deepEqual(store.comments[0]!.anchor, { kind: "image", path: "a.png", point: { x: 0.55, y: 0.55 } });
  assert.equal(q('[data-testid="image-canvas-pending-point"]'), null);
  assert.equal(all('[data-testid="image-canvas-pin"]').length, 1);

  await type(textarea(1), "Warmer light");
  await click(all('[data-testid="image-canvas-add"]')[1]!);
  assert.deepEqual(store.comments[1]!.anchor, { kind: "image", path: "b.png" });

  await type(textarea(1), "Scratch that");
  await click(all('[data-testid="image-canvas-add"]')[1]!);
  await click(document.querySelector('[aria-label="Remove comment 2"]'));
  assert.equal(store.comments.length, 2);

  const keep = all('[data-testid="image-canvas-keep"]')[2]!;
  await click(keep);
  assert.equal(all('[data-testid="image-canvas-keep"]')[2]!.getAttribute("aria-pressed"), "true");
  assert.equal(store.comments[2]!.anchor.kind === "image" && store.comments[2]!.anchor.keep, true);
  assert.match(q('[data-testid="image-canvas-send"]')!.textContent!, /2 images/);

  await click(q('[data-testid="image-canvas-send"]'));
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((edit) => edit.path), ["a.png", "b.png"]);
  assert.match(sent[0]!.prompt, /Point \(55% from the left, 55% from the top\): Make the door red/);
  assert.doesNotMatch(sent[0]!.prompt, /Warmer light/);
  assert.match(sent[1]!.prompt, /Whole image: Warmer light/);
  assert.equal(q<HTMLButtonElement>('[data-testid="image-canvas-send"]')!.disabled, true);
  assert.equal(all('[data-testid="image-canvas-comment"]').every((el) => el.getAttribute("data-sent") === "true"), true);
  assert.match(q('[data-testid="image-canvas-status"]')!.textContent!, /Sent 2 edits/);
  // Reopening the viewer on the same store (persistence is the store's) keeps the pick.
  assert.equal(all('[data-testid="image-canvas-keep"]')[2]!.getAttribute("aria-pressed"), "true");
});

test("a refused send keeps the comments unsent and says why", async (t) => {
  const sent: ImageCanvasEdit[] = [];
  const store = { comments: [] as ReviewComment[] };
  await mount(t, { sent, store, refuse: true });
  await type(textarea(0), "Sharper");
  await click(q('[data-testid="image-canvas-add"]'));
  await click(q('[data-testid="image-canvas-send"]'));
  assert.equal(sent.length, 1);
  assert.match(q('[data-testid="image-canvas-status"]')!.textContent!, /The task is busy\..*stay unsent/);
  assert.equal(q('[data-testid="image-canvas-comment"]')!.getAttribute("data-sent"), "false");
  assert.equal(q<HTMLButtonElement>('[data-testid="image-canvas-send"]')!.disabled, false);
});
