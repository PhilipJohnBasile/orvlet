// Report of one cross-editor theme import (specs/cross-editor-compatibility.md), shown above the
// custom theme draft in Settings → Appearance → Color theme.
import { TriangleAlert } from "lucide-react";
import type { CrossEditorThemeTranslation } from "@orvlet/shared/cross-editor-translation";

/**
 * What a cross-editor theme import did (specs/cross-editor-compatibility.md): provenance, how many
 * colors were translated, and everything that was skipped or has no Orvlet equivalent.
 */
export function ThemeImportReport({ translation }: { translation: CrossEditorThemeTranslation }) {
  const { report, theme } = translation;
  const ignoredSample = report.ignoredColorKeys.slice(0, 8).join(", ");
  const ignoredRest = report.ignoredColorKeyCount - Math.min(8, report.ignoredColorKeys.length);
  const formatLabel =
    report.format === "jetbrains-icls"
      ? "JetBrains color scheme"
      : report.format === "jetbrains-theme-json"
        ? "JetBrains UI theme"
        : report.format === "nova-css"
          ? "Nova theme"
          : "VS Code / Cursor theme";
  return (
    <div className="flex flex-col gap-1 rounded-xl border border-card-border bg-card p-3" data-testid="settings-theme-import-report">
      <p className="text-ui-sm font-medium text-foreground">
        {theme ? `Imported “${theme.name}”` : `Import failed${report.provenance.sourceName ? ` for “${report.provenance.sourceName}”` : ""}`}
        {` · ${formatLabel} · ${report.mapped.length} colors translated`}
      </p>
      <p className="text-ui-sm text-foreground-subtle">
        {report.appearance ? `${report.appearance[0]?.toUpperCase()}${report.appearance.slice(1)} · ` : ""}
        {report.provenance.fileLabel ? `Source ${report.provenance.fileLabel} · ` : ""}
        {report.provenance.publisher ? `By ${report.provenance.publisher} · ` : ""}
        {report.provenance.license ? `License ${report.provenance.license}` : "License not stated in the source."}
      </p>
      {translation.error ? <p role="alert" className="text-ui-sm text-destructive">{translation.error}</p> : null}
      {report.invalidColors.length > 0 ? (
        <p className="text-ui-sm text-foreground-subtle">
          Skipped {report.invalidColors.length} invalid color value{report.invalidColors.length === 1 ? "" : "s"}:{" "}
          {report.invalidColors.map((entry) => entry.key).join(", ")}.
        </p>
      ) : null}
      {report.ignoredColorKeyCount > 0 ? (
        <p className="text-ui-sm text-foreground-subtle">
          Ignored {report.ignoredColorKeyCount} colors with no Orvlet equivalent: {ignoredSample}
          {ignoredRest > 0 ? ` and ${ignoredRest} more` : ""}.
        </p>
      ) : null}
      {report.unsupported.map((piece) => (
        <p key={piece.kind} className="flex items-start gap-1.5 text-ui-sm text-warning">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>
            Not imported — {piece.kind}
            {piece.count ? ` (${piece.count})` : ""}: {piece.detail}
            {piece.items && piece.items.length > 0
              ? ` (${piece.items.slice(0, 8).join(", ")}${(piece.count ?? piece.items.length) > 8 ? ", …" : ""})`
              : ""}
          </span>
        </p>
      ))}
      {report.notes.map((note) => (
        <p key={note} className="text-ui-sm text-foreground-subtle">
          {note}
        </p>
      ))}
      {theme ? (
        <p className="text-ui-sm text-foreground-subtle">Select Apply theme to use the translated colors.</p>
      ) : null}
    </div>
  );
}
