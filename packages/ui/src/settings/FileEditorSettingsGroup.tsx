// Settings → Appearance → File editor (specs/file-editor.md, specs/settings-structure.md).
import { Card, CardContent } from "@/components/ui/card.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { useFileEditorSettings, type FileEditorSettings } from "@/lib/fileEditorSettings.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { AiCompletionSettingsRows } from "@/settings/AiCompletionSettingsRows.js";
import { FimComparisonSettingsGroup } from "@/settings/FimComparisonSettingsGroup.js";

const INDENT_STYLES: ReadonlyArray<readonly [FileEditorSettings["indentStyle"], string]> = [["auto", "Auto (match the file)"], ["tab", "Tabs"], ["2", "2 spaces"], ["4", "4 spaces"], ["8", "8 spaces"]];
const HANGING_INDENTS: ReadonlyArray<FileEditorSettings["hangingIndent"]> = [0, 2, 4, 8];

export function FileEditorSettingsGroup({ workspace = null }: { workspace?: { workspacePath: string; workspaceIdentity?: string } | null } = {}) {
  const settings = useFileEditorSettings((state) => state.settings);
  const update = useFileEditorSettings((state) => state.update);
  const toggle = (
    key: "autoPreviewGeneratedFiles" | "autoSave" | "vimMode" | "softWrap" | "wrapToIndent" | "showWhitespace" | "showGitChanges" | "showBlame" | "languageServers" | "showMinimap",
    label: string,
    description: string,
  ) => (
    <SettingsRow
      label={label}
      description={description}
      control={
        <Switch
          checked={settings[key]}
          aria-label={label}
          data-testid={`file-editor-setting-${key}`}
          onCheckedChange={(checked) => update({ [key]: checked })}
        />
      }
    />
  );
  return (
    <div className="min-w-0 space-y-3" data-testid="file-editor-settings">
      <div>
        <h3 className="text-ui-lg font-semibold text-foreground">File editor</h3>
        <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
          How files opened for editing in the Files pane behave. The font and size follow the Code tab.
        </p>
      </div>
      <Card className="border border-border bg-card py-0 shadow-none">
        <CardContent className="space-y-0 px-0">
          {toggle("autoPreviewGeneratedFiles", "Automatic previews", "When a task finishes, open the document, spreadsheet, slide deck or PDF it produced in the preview pane.")}
          {toggle("autoSave", "Auto save", "Save edits shortly after you stop typing. Turn off to save with Save and discard with Cancel; a file that changed on disk then offers Override or Discard.")}
          {toggle("vimMode", "Vim mode", "Normal, insert, visual and command-line modes. :w saves, :q closes the tab.")}
          {toggle("softWrap", "Wrap long lines", "Wrap lines at the edge of the editor instead of scrolling sideways.")}
          {toggle("wrapToIndent", "Wrap to indentation", "Continue a wrapped line under its first non-blank character.")}
          <SettingsRow
            label="Hanging indent"
            description="Extra indentation for the continuation of a wrapped line."
            control={
              <Select value={String(settings.hangingIndent)} onValueChange={(value) => update({ hangingIndent: Number(value) as FileEditorSettings["hangingIndent"] })}>
                <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Hanging indent">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {HANGING_INDENTS.map((columns) => (
                    <SelectItem key={columns} value={String(columns)}>
                      {columns === 0 ? "None" : `${columns} columns`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          />
          <SettingsRow
            label="Indentation"
            description="What the Tab key and automatic indentation insert. Auto follows each file's own indentation."
            control={
              <Select value={settings.indentStyle} onValueChange={(value) => update({ indentStyle: value as FileEditorSettings["indentStyle"] })}>
                <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Indentation" data-testid="settings-file-editor-indent">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {INDENT_STYLES.map(([value, label]) => (
                    <SelectItem key={value} value={value}>{label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          />
          {toggle("showWhitespace", "Show whitespace", "Render subtle dots for spaces, lines for tabs, and highlight trailing whitespace.")}
          {toggle("showGitChanges", "Show uncommitted changes", "Mark lines that differ from the last commit in the gutter.")}
          {toggle("showBlame", "Show blame", "Show the commit and author of each line in the gutter.")}
          {toggle("showMinimap", "Show minimap", "An overview of the whole file at the editor's right edge; click or drag it to scroll.")}
          {toggle(
            "languageServers",
            "Language servers",
            "Completion, hover, go to definition, rename, code actions and problems from the language servers below (local projects).",
          )}
          <AiCompletionSettingsRows />
        </CardContent>
      </Card>
      <FimComparisonSettingsGroup workspace={workspace} />
    </div>
  );
}
