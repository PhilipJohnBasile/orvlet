import { useState } from "react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/**
 * The engine appends text to the user message.
 *
 * dwf: the sub-agent receives each request = screenshot written instructions + driver additional results (the `submit_result`
 * JSON Schema of standard result), nudge. The whole line is engine text. When readers open the sub-agent transcript they want to see the script, let it work
 * "what"; the end note is a technical sample repeated verbatim — it is a disclosure that has already been revealed, but **do not delete**: check when charging
 * What is the sub-agent actually told? The boundary is marked by the engine in line `epilogueStart`. This is only a split and a cut.
 */

/** Split the line into original text and end note. Over the boundary or absence → no end note: better to show more than swallow the original text. */
export function splitUserInputEpilogue(
  text: string,
  epilogueStart: number | undefined,
): { body: string; epilogue?: string } {
  if (epilogueStart === undefined || epilogueStart < 0 || epilogueStart > text.length) {
    return { body: text };
  }
  return { body: text.slice(0, epilogueStart), epilogue: text.slice(epilogueStart) };
}

/**
 * Strip the vacuum at the start and the trailing `---` separator: the header in the original text marks "the original text up to here", and reveals
 * that the limit has already been expressed, whereas the second `---` (between the signs) is noise and is retained.
 */
function trimEpilogueLead(text: string): string {
  return text.replace(/^\s*(?:---[ \t]*\n)?/u, "").trimEnd();
}

export function ConversationUserInputEpilogue({ text }: { text: string }) {
  const { intl } = useOrvletIntl();
  const [open, setOpen] = useState(false);
  const label = intl.formatMessage({ id: "chat.userInput.epilogue.label" });
  return (
    <div data-v4-user-input-epilogue="true" className="flex min-w-0 flex-col gap-1">
      <button
        aria-expanded={open}
        className="flex items-center gap-1 self-start rounded-md text-ui-xs text-foreground-subtlest transition-colors hover:text-foreground"
        onClick={() => setOpen((current) => !current)}
        type="button"
      >
        {open ? (
          <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0" />
        ) : (
          <ChevronRightIcon aria-hidden="true" className="size-3 shrink-0" />
        )}
        {label}
      </button>
      {open ? (
        // At the end there is a shrunk JSON Schema, range in form; secondary color — it is reference material, not the original message.
        <pre
          className="max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-ui-sm text-foreground-subtle"
          data-v4-user-input-epilogue-body="true"
        >
          {trimEpilogueLead(text)}
        </pre>
      ) : null}
    </div>
  );
}
