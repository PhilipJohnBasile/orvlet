// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/designCanvas.test.ts
// Design canvas (specs/design-canvas.md): slide splitting, presets, names, the board model,
// presenting keys, the /design command, the tab identity and the task window `view`.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DESIGN_DEVICE_PRESETS,
  clampDesignZoom,
  isSlideDeckPath,
  nextDesignDocumentName,
  splitSlideDeck,
} from "@orvlet/shared/design-canvas";
import { openTaskWindowRequestSchema } from "@orvlet/shared";
import { taskWindowDescriptorSchema } from "../../shared/src/task-window-restore.js";
import {
  DESIGN_FRAME_ARTIFACT_OPTIONS,
  buildDesignBoard,
  presentationKey,
  projectRelativePath,
} from "../src/design-canvas/designCanvasModel.js";
import { liveMountOption } from "../src/artifacts/fileArtifactOptions.js";
import { parseLiveArtifactDeclaration } from "@orvlet/shared/live-artifacts";
import { readInitialDesignView } from "../src/design-canvas/InitialDesignCanvasOpener.js";
import { createArtifactSidePaneTab } from "../src/artifacts/openArtifactSidePane.js";
import { parseReviewSlashCommand } from "../src/review/useReviewSlashCommands.js";

test("slides split on --- outside code fences", () => {
  assert.deepEqual(splitSlideDeck("# One\n\n---\n\n## Two\r\n---\r\nThree"), ["# One", "## Two", "Three"]);
  assert.deepEqual(splitSlideDeck("# A\n```\n---\n```\n---\nB"), ["# A\n```\n---\n```", "B"]);
  assert.deepEqual(splitSlideDeck("text --- inline\n----\nmore"), ["text --- inline\n----\nmore"]);
  assert.deepEqual(splitSlideDeck(""), [""]);
  assert.deepEqual(splitSlideDeck("---\n---\nOnly"), ["Only"]);
});

test("presets, zoom, names and deck paths", () => {
  assert.deepEqual(DESIGN_DEVICE_PRESETS.map((preset) => preset.id), ["desktop", "tablet", "phone"]);
  assert.equal(clampDesignZoom(5), 1);
  assert.equal(clampDesignZoom(0), 0.25);
  assert.equal(clampDesignZoom(Number.NaN), 0.5);
  assert.equal(nextDesignDocumentName("prototype", []), "prototype-1.html");
  assert.equal(nextDesignDocumentName("prototype", ["prototype-1.html", "PROTOTYPE-2.HTML"]), "prototype-3.html");
  assert.equal(nextDesignDocumentName("slides", ["deck-1.slides.md"]), "deck-2.slides.md");
  assert.equal(isSlideDeckPath("/p/design/deck-1.slides.md"), true);
  assert.equal(isSlideDeckPath("/p/README.md"), false);
});

test("board: HTML prototypes, .slides.md decks, other artifacts", () => {
  const artifact = (path: string, kind: string, createdAt: number) =>
    ({ artifactId: path, path, kind, title: path.split("/").pop(), createdAt }) as never;
  const board = buildDesignBoard([
    artifact("/p/b.html", "html", 2),
    artifact("/p/a.html", "html", 1),
    artifact("/p/deck.slides.md", "markdown", 3),
    artifact("/p/notes.md", "markdown", 4),
    artifact("/p/logo.svg", "svg", 5),
  ]);
  assert.deepEqual(board.prototypes.map((entry) => entry.path), ["/p/a.html", "/p/b.html"]);
  assert.deepEqual(board.decks.map((entry) => entry.path), ["/p/deck.slides.md"]);
  assert.deepEqual(board.others.map((entry) => entry.path), ["/p/notes.md", "/p/logo.svg"]);
  assert.equal(projectRelativePath("/p", "/p/design/x.html"), "design/x.html");
  assert.equal(projectRelativePath("/p", "/q/x.html"), "/q/x.html");
});

test("presenting keys", () => {
  assert.equal(presentationKey("ArrowRight", 0, 3), 1);
  assert.equal(presentationKey(" ", 2, 3), 2);
  assert.equal(presentationKey("ArrowLeft", 0, 3), 0);
  assert.equal(presentationKey("End", 0, 3), 2);
  assert.equal(presentationKey("Escape", 1, 3), "exit");
  assert.equal(presentationKey("a", 1, 3), null);
});

test("/design, one canvas tab per task, and the design window request", () => {
  assert.deepEqual(parseReviewSlashCommand("/design"), { name: "design" });
  assert.equal(parseReviewSlashCommand("/design now"), null);
  const request = { taskId: "t1", workspacePath: "/p", target: { kind: "design-canvas", title: "Design canvas" } } as const;
  assert.equal(createArtifactSidePaneTab(request).id, createArtifactSidePaneTab(request).id);
  assert.match(createArtifactSidePaneTab(request).id, /design-canvas$/);

  assert.equal(openTaskWindowRequestSchema.safeParse({ taskId: "t1", workspacePath: "/p", view: "design" }).success, true);
  assert.equal(openTaskWindowRequestSchema.safeParse({ taskId: "t1", workspacePath: "/p", view: "other" }).success, false);
  assert.equal(
    taskWindowDescriptorSchema.safeParse({
      kind: "local",
      taskId: "t1",
      workspacePath: "/p",
      view: "design",
      bounds: { width: 960, height: 760, maximized: false },
    }).success,
    true,
    "a restored window keeps its view",
  );
  assert.deepEqual(readInitialDesignView("?windowRole=task&initialTaskId=t1&initialView=design"), { taskId: "t1" });
  assert.equal(readInitialDesignView("?windowRole=task&initialTaskId=t1"), null);
});

test("a prototype on the board is never mounted with the live bridge; the artifact pane still is", () => {
  const declaration = parseLiveArtifactDeclaration(
    '<html><head><meta name="orvlet-capabilities" content="state"></head><body></body></html>',
  );
  assert.ok(declaration, "the page declares live capabilities");
  assert.deepEqual(liveMountOption(declaration, "a1", DESIGN_FRAME_ARTIFACT_OPTIONS), {}, "no live bridge on the board");
  assert.deepEqual(liveMountOption(declaration, "a1", undefined), { live: { artifactId: "a1" } }, "the artifact pane runs it");
  assert.deepEqual(liveMountOption(null, "a1", undefined), {}, "an ordinary page is never live");
  assert.ok(DESIGN_FRAME_ARTIFACT_OPTIONS.pollIntervalMs >= 3_000, "frames check their files slowly");
});
