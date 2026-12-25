// Vim mode for the file editor (specs/file-editor.md, "Vim mode"). `@replit/codemirror-vim` is loaded
// only when the setting is on. Its ex commands are global, so they are registered once and find the
// editor they run in through the view.
import type { Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

export interface VimEditorHandlers {
  /** The editor's Save; resolves true when the file was saved (or nothing needed saving). */
  save(): Promise<boolean>;
  isDirty(): boolean;
  /** Closes the editor's tab. */
  close(): void;
  /** Discards the unsaved draft (`:q!`). */
  discard(): void;
  notify(message: string): void;
}

export const VIM_UNSAVED_MESSAGE = "No write since last change (add ! to override)";

const handlersByView = new WeakMap<EditorView, VimEditorHandlers>();

export function setVimEditorHandlers(view: EditorView, handlers: VimEditorHandlers): void {
  handlersByView.set(view, handlers);
}

export function clearVimEditorHandlers(view: EditorView): void {
  handlersByView.delete(view);
}

interface ExParamsLike {
  argString?: string;
}
interface VimApiLike {
  defineEx(name: string, prefix: string | undefined, func: (cm: never, params: ExParamsLike) => void): void;
}

function handlersFor(cm: unknown): VimEditorHandlers | undefined {
  const view = (cm as { cm6?: EditorView } | null)?.cm6;
  return view ? handlersByView.get(view) : undefined;
}

function hasBang(params: ExParamsLike): boolean {
  return (params.argString ?? "").trimStart().startsWith("!");
}

/** Runs the editor side of an ex command; exported for tests of the wiring. */
export async function runVimExCommand(
  handlers: VimEditorHandlers,
  command: "write" | "quit" | "wq" | "xit",
  bang = false,
): Promise<void> {
  switch (command) {
    case "write":
      await handlers.save();
      return;
    case "quit":
      if (bang) {
        handlers.discard();
        handlers.close();
      } else if (handlers.isDirty()) {
        handlers.notify(VIM_UNSAVED_MESSAGE);
      } else {
        handlers.close();
      }
      return;
    case "wq":
      if (await handlers.save()) handlers.close();
      return;
    case "xit":
      if (!handlers.isDirty() || (await handlers.save())) handlers.close();
      return;
  }
}

let registered = false;

export function registerVimExCommands(vim: VimApiLike): void {
  if (registered) return;
  registered = true;
  const define = (name: string, prefix: string, command: "write" | "quit" | "wq" | "xit") =>
    vim.defineEx(name, prefix, (cm, params) => {
      const handlers = handlersFor(cm);
      if (handlers) void runVimExCommand(handlers, command, hasBang(params));
    });
  define("write", "w", "write");
  define("quit", "q", "quit");
  define("wq", "wq", "wq");
  define("xit", "x", "xit");
}

export interface LoadedVim {
  extension: Extension;
  /** Reports the Vim mode ("normal", "insert", "visual", "replace") of a view with the extension. */
  watchMode(view: EditorView, onMode: (mode: string) => void): void;
}

/**
 * Loads the Vim extension and wires its ex commands; the bundle is fetched only when Vim mode is on.
 * The package's own status panel is not used: it fails when the extension is added to a running view,
 * so the editor shows the mode in its toolbar instead.
 */
export async function loadVimExtension(): Promise<LoadedVim> {
  const module = await import("@replit/codemirror-vim");
  registerVimExCommands(module.Vim as unknown as VimApiLike);
  return {
    extension: module.vim(),
    watchMode(view, onMode) {
      const cm = module.getCM(view);
      if (!cm) return;
      onMode("normal");
      cm.on("vim-mode-change", (event: { mode?: string; subMode?: string }) => {
        onMode(event.subMode ? `${event.mode ?? "normal"} ${event.subMode}` : (event.mode ?? "normal"));
      });
    },
  };
}
