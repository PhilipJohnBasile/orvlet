import type { CSSProperties } from "react";
import { Braces, ChevronRight, CirclePlus, Columns2, Folder, Terminal } from "lucide-react";
import {
  SYNTAX_THEME_TOKEN_NAMES,
  codeThemeCssVariables,
  themeCssVariables,
  type ThemeAppearance,
  type ThemeTokens,
} from "@orvlet/shared/color-themes";
import { EDITOR_SYNTAX_PALETTE } from "@/file-editor/codemirror/syntaxPalette.js";
import { cn } from "@/components/lib/utils.js";

const resetSyntax = Object.fromEntries(SYNTAX_THEME_TOKEN_NAMES.map((key) => [`--color-${key}`, "initial"]));
const resetCodeSyntax = Object.fromEntries(SYNTAX_THEME_TOKEN_NAMES.map((key) => [`--code-${key}`, "initial"]));
const ansiNames = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
const ansiSlots = [...ansiNames, ...ansiNames.map((name) => `bright-${name}`)];

const keyword = "text-[var(--ed-keyword)]";
const functionName = "text-[var(--ed-function)]";
const string = "text-[var(--ed-string)]";
const number = "text-[var(--ed-value)]";
const comment = "text-[var(--ed-comment)] italic";

const sampleLines = [
  <span className={comment}>{"// Workspace note"}</span>,
  <><span className={keyword}>const</span> title = <span className={string}>"Notes"</span></>,
  <><span className={keyword}>const</span> revision = <span className={number}>3</span></>,
  <><span className={keyword}>function</span> <span className={functionName}>saveNote</span>() {"{"}</>,
  <>{"  "}<span className={keyword}>return</span> {"{ title }"}</>,
  <span>{"}"}</span>,
];

/** Original workspace sample, with isolated appearance fallback and optional independent Code theme pane. */
export function ThemeWorkspaceMiniature({
  appearance,
  tokens,
  codeAppearance,
  codeTokens,
  showAnsi = false,
}: {
  appearance: ThemeAppearance;
  tokens: ThemeTokens;
  codeAppearance?: ThemeAppearance;
  codeTokens?: ThemeTokens;
  showAnsi?: boolean;
}) {
  const effectiveCodeAppearance = codeAppearance ?? appearance;
  const effectiveCodeTokens = codeTokens ?? tokens;
  const independentCode = codeTokens !== undefined || codeAppearance !== undefined;
  const style = {
    ...resetSyntax,
    ...resetCodeSyntax,
    ...themeCssVariables(tokens, { accentActive: false, increasedContrast: false }),
    ...codeThemeCssVariables(effectiveCodeTokens, effectiveCodeAppearance, { independent: independentCode }),
    ...EDITOR_SYNTAX_PALETTE,
  } as CSSProperties;
  const codePaneStyle = {
    backgroundColor: "var(--code-bg, var(--color-background))",
    color: "var(--code-fg, var(--color-foreground))",
  } as CSSProperties;
  return (
    <div
      aria-hidden={showAnsi ? undefined : true}
      className={cn(
        "theme-orvlet-" + appearance,
        "@container min-w-0 overflow-hidden bg-background text-foreground",
        showAnsi && "rounded-xl border border-card-border",
      )}
      data-testid="theme-workspace-miniature"
      data-theme-appearance={appearance}
      style={style}
    >
      <div
        aria-hidden="true"
        className="grid aspect-[2/1] min-h-[6.5rem] grid-rows-[19%_1fr] overflow-hidden text-[clamp(6px,3.4cqi,11px)] leading-tight"
      >
        <div className="grid grid-cols-[1fr_auto_1fr] items-center border-b border-border bg-header px-[4cqi]">
          <div className="flex gap-[1cqi] text-foreground-subtle">
            <span className="size-[0.5em] rounded-full bg-current opacity-75" />
            <span className="size-[0.5em] rounded-full bg-current opacity-45" />
            <span className="size-[0.5em] rounded-full bg-current opacity-25" />
          </div>
          <span className="font-semibold">Orvlet</span>
          <Columns2 className="size-[1.2em] justify-self-end text-foreground-subtle" />
        </div>
        <div className="grid min-h-0 grid-cols-[33%_1fr]">
          <div className="flex min-w-0 flex-col gap-[0.4em] border-r border-border bg-sidebar p-[0.55em]">
            <span className="px-[0.3em] font-medium text-foreground-subtle">Workspace</span>
            <span className="flex items-center gap-[0.3em] truncate px-[0.3em] py-[0.15em] font-medium text-foreground">
              <CirclePlus className="size-[0.95em] shrink-0 text-foreground-subtle" /> New task
            </span>
            <span className="flex items-center gap-[0.25em] truncate px-[0.3em]"><Folder className="size-[1em] shrink-0 text-foreground-subtle" /> Field notes</span>
            <span className="flex items-center gap-[0.25em] truncate rounded-sm bg-selected px-[0.3em] py-[0.25em] font-medium">
              <ChevronRight className="size-[0.9em] shrink-0 text-brand" /> notes.ts
            </span>
          </div>
          <div className="flex min-w-0 flex-col">
            <div
              className="flex items-center justify-between border-b border-border bg-panel pr-[0.45em]"
              style={
                effectiveCodeAppearance !== appearance
                  ? { borderBottomColor: "var(--color-input-border)" }
                  : undefined
              }
            >
              <span className="inline-flex items-center gap-[0.35em] border-r border-border bg-card px-[0.8em] py-[0.45em]">
                <Braces className="size-[1em] text-brand" /> notes.ts
              </span>
              <span className="inline-flex items-center rounded-sm bg-primary px-[0.55em] py-[0.18em] font-medium whitespace-nowrap text-primary-foreground">
                Run
              </span>
            </div>
            <div
              data-testid="theme-workspace-miniature-code"
              data-code-appearance={effectiveCodeAppearance}
              className="flex-1 overflow-hidden py-[0.3em] font-mono text-[0.93em] leading-[1.28]"
              style={codePaneStyle}
            >
              {sampleLines.map((line, index) => (
                <div
                  key={index}
                  className="flex whitespace-pre"
                  style={index === 3 ? { backgroundColor: "var(--ed-current-line)" } : undefined}
                >
                  <span
                    className="w-[2em] shrink-0 pr-[0.6em] text-right"
                    style={{ color: "var(--code-fg-subtlest, var(--color-foreground-subtle))" }}
                  >
                    {index + 1}
                  </span>
                  <span>{line}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
      {showAnsi ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-border bg-[var(--color-terminal-bg)] px-3 py-2 text-[var(--color-terminal-fg)]">
          <span className="flex items-center gap-1.5 text-ui-xs"><Terminal className="size-3" /> Terminal ANSI</span>
          <div className="grid flex-1 grid-cols-8 gap-0.5 sm:grid-cols-16" aria-label="Terminal ANSI colors" role="list">
            {ansiSlots.map((name) => (
              <span
                key={name}
                role="listitem"
                aria-label={name.replace("-", " ")}
                title={`${name.replace("-", " ")}${tokens[`terminal-${name}` as keyof ThemeTokens] ? ` · ${tokens[`terminal-${name}` as keyof ThemeTokens]}` : ""}`}
                className="h-3 min-w-1.5 rounded-xs ring-1 ring-inset ring-current/15"
                style={{ backgroundColor: `var(--color-terminal-${name})` }}
              />
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
