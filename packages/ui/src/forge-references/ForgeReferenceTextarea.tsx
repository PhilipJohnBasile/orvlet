// A controlled writing field: the parent owns the draft, this field owns only transient completion.
import { useEffect, useId, useRef, useState, type ComponentProps } from "react";
import { forgeReferenceSuggestionsSchema, type ForgeReferenceSuggestion } from "@orvlet/shared";
import { Textarea } from "@/components/ui/textarea.js";
import { useServices } from "@/hooks/useServices.js";
import { referenceToken, type ReferenceToken } from "./referenceToken.js";

type Props = ComponentProps<typeof Textarea> & {
  workspacePath: string;
  workspaceIdentity?: string;
  /** The parent form's lifetime (PR number, mode or thread), distinct from its mutable text. */
  draftKey?: string | number;
};
type Search = { text: string; start: number; end: number; token: ReferenceToken; generation: number; service: ReturnType<typeof useServices>["gitService"] };

export function ForgeReferenceTextarea(props: Props) {
  return <ReferenceEditor key={JSON.stringify([props.workspacePath, props.workspaceIdentity?.trim() || props.workspacePath, props.draftKey])} {...props} />;
}

function ReferenceEditor({ workspacePath, workspaceIdentity, draftKey: _draftKey, ...props }: Props) {
  const { gitService } = useServices();
  const latest = useRef({ gitService, value: props.value, disabled: props.disabled, readOnly: props.readOnly });
  latest.current = { gitService, value: props.value, disabled: props.disabled, readOnly: props.readOnly };
  const editor = useRef<HTMLTextAreaElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const generation = useRef(0);
  const composing = useRef(false);
  const activeSearch = useRef<Search | null>(null);
  const [results, setResults] = useState<{ search: Search; items: ForgeReferenceSuggestion[] } | null>(null);
  const [error, setError] = useState<Search | null>(null);
  const [active, setActive] = useState(0);
  const listId = useId();

  function invalidate() {
    generation.current += 1;
    clearTimeout(timer.current);
    activeSearch.current = null;
    setResults(null); setError(null); setActive(0);
  }
  useEffect(() => () => { generation.current += 1; clearTimeout(timer.current); }, [gitService]);

  function isCurrent(search: Search) {
    const node = editor.current;
    return generation.current === search.generation && latest.current.gitService === search.service &&
      latest.current.value === search.text && !latest.current.disabled && !latest.current.readOnly &&
      !composing.current && node?.value === search.text && node.selectionStart === search.start && node.selectionEnd === search.end;
  }

  function schedule(node: HTMLTextAreaElement) {
    invalidate();
    if (composing.current || props.disabled || props.readOnly) return;
    const token = referenceToken(node.value, node.selectionStart, node.selectionEnd);
    if (!token) return;
    const search: Search = { text: node.value, start: node.selectionStart, end: node.selectionEnd, token, generation: generation.current, service: gitService };
    activeSearch.current = search;
    timer.current = setTimeout(() => {
      if (!isCurrent(search)) return;
      void (async () => {
        try {
          const response = await gitService.forgeReferenceSuggestions({ workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}), sigil: token.sigil, query: token.query });
          if (!isCurrent(search)) return;
          if (!response.ok) { setError(search); return; }
          const parsed = forgeReferenceSuggestionsSchema.safeParse(response.value);
          if (!parsed.success || parsed.data.some((item) => !item.token.startsWith(token.sigil))) {
            setError(search); return;
          }
          setResults({ search, items: parsed.data });
        } catch {
          if (isCurrent(search)) setError(search);
        }
      })();
    }, 250);
  }
  const items = results && isCurrent(results.search) ? results.items : [];
  function choose(item: ForgeReferenceSuggestion) {
    if (!results || !isCurrent(results.search) || !editor.current) return;
    const node = editor.current;
    const { token } = results.search;
    invalidate();
    // Use the editor's replacement operation, then the parent's normal change path.
    // No form submission or platform command is involved.
    node.setRangeText(item.token, token.start, token.end, "end");
    props.onChange?.({ target: node, currentTarget: node } as React.ChangeEvent<HTMLTextAreaElement>);
    node.focus();
  }

  return <div className="relative">
    <Textarea {...props} ref={editor}
      aria-autocomplete="list" aria-controls={items.length ? listId : undefined}
      aria-expanded={items.length > 0} aria-activedescendant={items.length ? `${listId}-${active}` : undefined}
      onChange={(event) => { props.onChange?.(event); schedule(event.currentTarget); }}
      onCompositionStart={(event) => { composing.current = true; invalidate(); props.onCompositionStart?.(event); }}
      onCompositionEnd={(event) => { composing.current = false; props.onCompositionEnd?.(event); schedule(event.currentTarget); }}
      onSelect={(event) => {
        props.onSelect?.(event);
        const search = activeSearch.current;
        if (search && (event.currentTarget.selectionStart !== search.start || event.currentTarget.selectionEnd !== search.end)) invalidate();
      }}
      onBlur={(event) => { invalidate(); props.onBlur?.(event); }}
      onKeyDown={(event) => {
        props.onKeyDown?.(event);
        if (event.defaultPrevented || composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
          event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        if (event.key === "Escape" && (activeSearch.current || error)) { event.preventDefault(); event.stopPropagation(); invalidate(); }
        else if (items.length && ["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) {
          event.preventDefault(); event.stopPropagation();
          if (event.key === "Enter") choose(items[active]!);
          else setActive((index) => (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
        }
      }} />
    {items.length ? <ul id={listId} role="listbox" aria-label="Repository references"
      className="absolute z-50 flex max-h-48 w-full flex-col gap-0.5 overflow-auto rounded-lg border border-popover-border bg-menu p-1 shadow-md">
      {items.map((item, index) => <li key={item.token} id={`${listId}-${index}`} role="option" aria-selected={index === active}
        className={`cursor-pointer rounded-md px-2 py-1 text-ui-base ${index === active ? "bg-menu-hover" : ""}`}
        onMouseDown={(event) => event.preventDefault()} onMouseMove={() => setActive(index)} onClick={() => choose(item)}>
        {item.label}
      </li>)}
    </ul> : null}
    {error && isCurrent(error) ? <p role="status" className="text-ui-sm text-foreground-subtle">Reference suggestions are unavailable. Your draft is unchanged.</p> : null}
  </div>;
}
