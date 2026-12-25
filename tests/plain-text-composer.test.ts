import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  createEditor,
  FORMAT_TEXT_COMMAND,
} from "lexical";
import { appSettingsSchema, appSettingsPatchSchema } from "../packages/shared/src/index.js";
import { createSettingService } from "../packages/services/src/setting/settingService.js";
// These headless node tests retain asset URLs without loading image bytes; real DOM is qualified in Electron.
// The UI sources use the "@/" alias from packages/ui/tsconfig.json, which this root runner does not load.
const uiSource = new URL("../packages/ui/src/", import.meta.url);
registerHooks({
  resolve(specifier, context, next) {
    return specifier.startsWith("@/") ? next(new URL(specifier.slice(2), uiSource).href, context) : next(specifier, context);
  },
  load(url, context, next) {
    return /\.(png|svg|woff2)$/u.test(url)
      ? { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(url)}` }
      : next(url, context);
  },
});
const { $createPromptMentionNode, PromptMentionNode } =
  await import("../packages/ui/src/mentions/nodes/PromptMentionNode.js");
const { $getPromptMarkdown, $getPromptSelectionMarkdown } =
  await import("../packages/ui/src/mentions/promptSerialization.js");
const { registerPlainTextComposer } =
  await import("../packages/ui/src/prompt-editor/PlainTextComposerPlugin.js");
type MentionNode = InstanceType<typeof PromptMentionNode>;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const mention = {
  id: "file-1",
  category: "files" as const,
  label: "notes.md",
  value: "docs/notes.md",
  markdown: "[@notes.md](docs/notes.md)",
  data: { path: "docs/notes.md" },
};

function editor() {
  return createEditor({
    namespace: "plain-test",
    nodes: [PromptMentionNode],
    onError: (error) => {
      throw error;
    },
  });
}

test("plain preference defaults safely, rejects invalid patches and persists through the existing owner", async () => {
  assert.equal(appSettingsSchema.parse({}).composerPlainText, false);
  assert.equal(
    appSettingsSchema.parse({ composerPlainText: "true", memoryEnabled: true }).composerPlainText,
    false,
  );
  assert.equal(
    appSettingsSchema.parse({ composerPlainText: "true", memoryEnabled: true }).memoryEnabled,
    true,
  );
  assert.equal(appSettingsPatchSchema.safeParse({ composerPlainText: "true" }).success, false);
  const home = await mkdtemp(join(tmpdir(), "orvlet-plain-composer-settings-"));
  const previous = process.env.ORVLET_DESKTOP_HOME_DIR;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  try {
    const service = createSettingService();
    await service.update({ composerPlainText: true, memoryEnabled: true });
    assert.equal((await createSettingService().get()).composerPlainText, true);
    const path = join(home, ".orvlet/v2/setting.json");
    const before = await readFile(path, "utf8");
    await assert.rejects(service.update({ composerPlainText: "bad" } as never));
    assert.equal(await readFile(path, "utf8"), before);
    await service.update({ composerPlainText: false });
    const restored = await createSettingService().get();
    assert.equal(restored.composerPlainText, false);
    assert.equal(restored.memoryEnabled, true);
    await writeFile(
      path,
      JSON.stringify({ ...restored, composerPlainText: "invalid", futurePreference: "preserve" }),
    );
    const legacy = await createSettingService().get();
    assert.equal(legacy.composerPlainText, false);
    assert.equal(legacy.memoryEnabled, true);
    await createSettingService().update({ composerPlainText: true });
    const recovered = JSON.parse(await readFile(path, "utf8"));
    assert.equal(recovered.memoryEnabled, true);
    assert.equal(recovered.futurePreference, "preserve");
  } finally {
    if (previous === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previous;
  }
});

test("plain projection preserves canonical references, metadata, selection and the existing JSON schema", async () => {
  const instance = editor();
  let mentionKey = "";
  instance.update(
    () => {
      const paragraph = $createParagraphNode()
        .setFormat("right")
        .setIndent(2)
        .setStyle("color:red");
      const text = $createTextNode("**literal** ").setFormat("bold").setStyle("color:red");
      const token = $createPromptMentionNode(mention).setFormat("italic").setStyle("color:blue");
      mentionKey = token.getKey();
      paragraph.append(text, token);
      $getRoot().append(paragraph);
      token.select(0, token.getTextContentSize());
    },
    { discrete: true },
  );
  const canonical = instance.getEditorState().read(() => $getPromptMarkdown());
  let dispose = registerPlainTextComposer(instance, true);
  await settle();
  instance.getEditorState().read(() => {
    const [text, token] = $getRoot().getAllTextNodes();
    assert.equal(text.getFormat(), 0);
    assert.equal(text.getStyle(), "");
    assert.equal(token.getTextContent(), mention.markdown);
    assert.equal(token.getKey(), mentionKey);
    assert.equal(token.getFormat(), 0);
    assert.equal(token.getStyle(), "");
    const paragraph = $getRoot().getFirstChildOrThrow();
    assert.equal(paragraph.exportJSON().format, "");
    assert.equal(paragraph.exportJSON().indent, 0);
    assert.deepEqual((token as MentionNode).getMention(), { ...mention, description: "" });
    assert.equal($getPromptMarkdown(), canonical);
    const selected = $getSelection();
    assert.ok($isRangeSelection(selected));
    assert.equal(selected.focus.offset, mention.markdown.length);
    assert.equal($getPromptSelectionMarkdown(selected), mention.markdown);
    assert.equal((token as MentionNode).exportJSON().text, "notes.md");
    assert.equal(
      $getRoot().getFirstChildOrThrow().getTextContent(),
      "**literal** " + mention.markdown,
    );
  });
  assert.equal(instance.dispatchCommand(FORMAT_TEXT_COMMAND, "bold"), true);
  const serialized = instance.getEditorState().toJSON();
  const tokenJson = (serialized.root.children[0] as { children: Record<string, unknown>[] })
    .children[1];
  assert.equal("plainText" in tokenJson, false);
  assert.equal("label" in tokenJson, false);
  tokenJson.format = 1;
  tokenJson.style = "font-size:88px";
  instance.setEditorState(instance.parseEditorState(JSON.stringify(serialized)));
  await settle();
  instance.getEditorState().read(() => {
    const token = $getRoot().getAllTextNodes()[1] as MentionNode;
    assert.equal(token.getTextContent(), mention.markdown);
    assert.equal(token.isPlainText(), true);
    assert.equal(token.getFormat(), 0);
    assert.equal(token.getStyle(), "");
    assert.equal($getPromptMarkdown(), canonical);
  });
  dispose();
  dispose = registerPlainTextComposer(instance, false);
  await settle();
  instance.getEditorState().read(() => {
    const token = $getRoot().getAllTextNodes()[1] as MentionNode;
    assert.equal(token.getTextContent(), "notes.md");
    assert.equal(token.isPlainText(), false);
    assert.equal(token.getMarkdown(), mention.markdown);
    assert.deepEqual(token.getMention(), { ...mention, description: "" });
    assert.equal($getPromptMarkdown(), canonical);
  });
  dispose();
});

test("edits and imported rich state cannot reintroduce formatting while plain mode is active", async () => {
  const instance = editor();
  const dispose = registerPlainTextComposer(instance, true);
  instance.update(
    () => {
      $getRoot().append(
        $createParagraphNode().append(
          $createTextNode("literal").setFormat("italic").setStyle("font-size:99px"),
        ),
      );
    },
    { discrete: true },
  );
  await settle();
  const plain = instance.getEditorState().toJSON();
  const text = (plain.root.children[0] as { children: Record<string, unknown>[] }).children[0];
  assert.equal(text.format, 0);
  assert.equal(text.style, "");
  text.format = 1;
  text.style = "color:red";
  instance.setEditorState(instance.parseEditorState(JSON.stringify(plain)));
  await settle();
  instance.getEditorState().read(() => {
    const [node] = $getRoot().getAllTextNodes();
    assert.equal(node.getFormat(), 0);
    assert.equal(node.getStyle(), "");
    assert.equal(node.getTextContent(), "literal");
  });
  dispose();
});
