// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3131: the composer shows its Markdown styled as typed (headings, quotes, lists, task items, rules, fenced code)
// and offers a language picker on a fenced block. Styling is DOM attributes on each line's text span; the draft text
// and editor state are untouched, so the sent text equals the typed Markdown and the raw markers stay visible.
// Off with the plain-text composer setting.
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $getRoot, $getSelection, $isLineBreakNode, $isRangeSelection, $isTextNode, type LexicalEditor } from "lexical";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { $getPlainTextCaret } from "@/prompt-editor/lexicalPlainTextOffsets.js";
import { $applyEdit } from "@/prompt-editor/MarkdownEditingPlugin.js";
import { FENCE_LANGUAGES, classifyMarkdownLines, setFenceLanguage, type MarkdownLineRole } from "@/prompt-editor/markdownLineStyles.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

interface Snapshot {
  text: string;
  roles: MarkdownLineRole[];
  /** Per line: the keys of its text nodes. */
  lineKeys: string[][];
  caretLine: number;
}

function readSnapshot(editor: LexicalEditor): Snapshot {
  return editor.getEditorState().read(() => {
    const lines: string[] = [""];
    const lineKeys: string[][] = [[]];
    const children = $getRoot().getChildren();
    children.forEach((paragraph, index) => {
      if (index > 0) {
        lines.push("", "");
        lineKeys.push([], []);
      }
      const nodes = "getChildren" in paragraph ? (paragraph as unknown as { getChildren(): unknown[] }).getChildren() : [];
      for (const node of nodes as Array<Parameters<typeof $isLineBreakNode>[0]>) {
        if ($isLineBreakNode(node)) {
          lines.push("");
          lineKeys.push([]);
        } else if ($isTextNode(node)) {
          lines[lines.length - 1] += node.getTextContent();
          lineKeys[lineKeys.length - 1]!.push(node.getKey());
        }
      }
    });
    const text = lines.join("\n");
    const caret = $getPlainTextCaret();
    const selection = $getSelection();
    const caretLine = caret !== null && $isRangeSelection(selection) ? text.slice(0, caret).split("\n").length - 1 : -1;
    return { text, roles: classifyMarkdownLines(text), lineKeys, caretLine };
  });
}

function openingFenceOf(roles: MarkdownLineRole[], line: number): number {
  for (let index = line; index >= 0; index -= 1) {
    if (roles[index]?.fenceOpen) return index;
    if (roles[index]?.kind !== "code" && roles[index]?.kind !== "fence") return -1;
  }
  return -1;
}

export function MarkdownStylingPlugin({ disabled }: { disabled?: boolean }) {
  const [editor] = useLexicalComposerContext();
  const plain = useOptionalSettingsSnapshot()?.composerPlainText === true;
  const [picker, setPicker] = useState<{ line: number; language: string; top: number } | null>(null);
  const off = disabled || plain;

  const apply = useCallback(() => {
    const snapshot = readSnapshot(editor);
    const seen = new Set<HTMLElement>();
    snapshot.roles.forEach((role, line) => {
      for (const key of snapshot.lineKeys[line] ?? []) {
        const element = editor.getElementByKey(key);
        if (!element) continue;
        seen.add(element);
        element.dataset.mdKind = role.kind;
        if (role.level) element.dataset.mdLevel = String(role.level);
        else delete element.dataset.mdLevel;
        if (line === snapshot.caretLine) element.dataset.mdCaret = "true";
        else delete element.dataset.mdCaret;
      }
    });
    const root = editor.getRootElement();
    root?.querySelectorAll<HTMLElement>("[data-md-kind]").forEach((element) => {
      if (seen.has(element)) return;
      delete element.dataset.mdKind;
      delete element.dataset.mdLevel;
      delete element.dataset.mdCaret;
    });
    const opening = snapshot.caretLine >= 0 ? openingFenceOf(snapshot.roles, snapshot.caretLine) : -1;
    const openKey = opening >= 0 ? snapshot.lineKeys[opening]?.[0] : undefined;
    const openElement = openKey ? editor.getElementByKey(openKey) : null;
    if (opening >= 0 && openElement && root) {
      setPicker({ line: opening, language: snapshot.roles[opening]?.language ?? "", top: openElement.offsetTop - root.scrollTop });
    } else setPicker(null);
  }, [editor]);

  useEffect(() => {
    if (off) {
      editor.getRootElement()?.querySelectorAll<HTMLElement>("[data-md-kind]").forEach((element) => {
        delete element.dataset.mdKind;
        delete element.dataset.mdLevel;
        delete element.dataset.mdCaret;
      });
      setPicker(null);
      return undefined;
    }
    apply();
    return editor.registerUpdateListener(() => apply());
  }, [apply, editor, off]);

  const root = editor.getRootElement();
  const host = root?.parentElement;
  if (off || !picker || !host) return null;
  const languages = FENCE_LANGUAGES.includes(picker.language as (typeof FENCE_LANGUAGES)[number]) ? FENCE_LANGUAGES : [...FENCE_LANGUAGES, picker.language];
  return createPortal(
    <Select value={picker.language} onValueChange={(nextValue) => {
        const text = readSnapshot(editor).text;
        const edit = setFenceLanguage(text, picker.line, nextValue);
        if (edit) editor.update(() => $applyEdit(edit), { discrete: true });
        editor.focus();
      }}>
<SelectTrigger size="sm" className="h-7 absolute right-1 z-10 text-ui-sm" data-testid="composer-code-language" aria-label="Code block language" style={{ top: Math.max(0, picker.top) }} onMouseDown={(event) => event.stopPropagation()}>
<SelectValue />
</SelectTrigger>
<SelectContent>
      {languages.map((language) => (
        <SelectItem value={language} key={language}>
          {language === "" ? "No language" : language}
        </SelectItem>
      ))}
    </SelectContent>
</Select>,
    host,
  );
}
