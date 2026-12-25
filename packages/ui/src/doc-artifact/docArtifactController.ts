// Owns the open doc artifact in the window: draft, autosave, reload and Send to agent
// (specs/doc-artifact.md). Files go through `DocFilePort`, agent messages through `sendToAgent`
// (the task message path); nothing here writes the file any other way.
import {
  addComment, addTab, buildAgentCommentMessage, mentionsAgent, removeTab, renameTab, setCommentState,
  setTabHtml, type DocArtifact, type DocComment,
} from "./docArtifactModel.js";
import {
  createAutosaver, loadDoc, realScheduler, saveDoc, type DocAutosaver, type DocFilePort, type Scheduler,
} from "./docArtifactPersistence.js";

export interface DocViewState {
  status: "loading" | "ready" | "error";
  doc: DocArtifact | null;
  activeTabId: string | null;
  saving: boolean;
  dirty: boolean;
  message: string | null;
}

export type SendToAgent = (text: string) => Promise<{ ok: true } | { ok: false; reason: string }>;

export interface DocControllerOptions {
  path: string;
  file: DocFilePort;
  sendToAgent: SendToAgent;
  scheduler?: Scheduler;
}

export class DocController {
  private state: DocViewState = { status: "loading", doc: null, activeTabId: null, saving: false, dirty: false, message: null };
  private base: DocArtifact | null = null;
  private sha = "";
  private readonly listeners = new Set<() => void>();
  private readonly saver: DocAutosaver;

  constructor(private readonly options: DocControllerOptions) {
    this.saver = createAutosaver(() => this.saveNow(), options.scheduler ?? realScheduler);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getState = (): DocViewState => this.state;

  private set(patch: Partial<DocViewState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** Loads (or reloads after the agent wrote) the file; unsaved edits are saved first. */
  async load(): Promise<void> {
    if (this.state.dirty) await this.saver.flush();
    const observed = this.state.doc;
    const result = await loadDoc(this.options.file);
    if (!result.ok) {
      this.set({ status: "error", message: result.message });
      return;
    }
    // The user typed while the read was in flight: their draft is newer than the disk version.
    if (this.state.doc !== observed || this.state.dirty) return;
    this.base = result.doc;
    this.sha = result.sha256;
    const active = this.state.activeTabId;
    this.set({
      status: "ready", doc: result.doc, message: null, dirty: false,
      activeTabId: result.doc.tabs.some((t) => t.id === active) ? active : (result.doc.tabs[0]?.id ?? null),
    });
  }

  private change(next: DocArtifact, patch: Partial<DocViewState> = {}): void {
    this.set({ doc: next, dirty: true, ...patch });
    this.saver.schedule();
  }

  selectTab(tabId: string): void {
    void this.saver.flush();
    this.set({ activeTabId: tabId });
  }
  edit(html: string): void {
    const { doc, activeTabId } = this.state;
    if (doc && activeTabId) this.change(setTabHtml(doc, activeTabId, html));
  }
  newTab(): void {
    const { doc } = this.state;
    if (!doc) return;
    const next = addTab(doc);
    this.change(next, { activeTabId: next.tabs[next.tabs.length - 1]?.id ?? null });
  }
  rename(tabId: string, title: string): void {
    if (this.state.doc) this.change(renameTab(this.state.doc, tabId, title));
  }
  closeTab(tabId: string): void {
    const { doc } = this.state;
    if (!doc) return;
    const next = removeTab(doc, tabId);
    if (next === doc) return;
    this.change(next, { activeTabId: this.state.activeTabId === tabId ? (next.tabs[0]?.id ?? null) : this.state.activeTabId });
  }
  resolve(id: string, resolved: boolean): void {
    if (this.state.doc) this.change(setCommentState(this.state.doc, id, { resolved }));
  }

  /** Adds a user comment; with `sendToAgent` and an @agent mention it is sent through the task. */
  async comment(body: string, sendToAgent: boolean, parentId?: string): Promise<void> {
    const { doc, activeTabId } = this.state;
    if (!doc || !activeTabId) return;
    const id = `c-${Date.now().toString(36)}-${doc.comments.length}`;
    let next = addComment(doc, { id, tabId: activeTabId, author: "user", body, ...(parentId ? { parentId } : {}) });
    if (next === doc) return;
    this.change(next);
    if (!sendToAgent || !mentionsAgent(body)) return;
    await this.saver.flush();
    const saved = this.state.doc ?? next;
    const comment = saved.comments.find((c) => c.id === id) as DocComment;
    const result = await this.options.sendToAgent(buildAgentCommentMessage({ path: this.options.path, doc: saved, comment }));
    next = setCommentState(this.state.doc ?? saved, id, { sendState: result.ok ? "sent" : "failed" });
    this.change(next, result.ok ? {} : { message: `The agent did not get the comment: ${result.reason}` });
  }

  private async saveNow(): Promise<void> {
    const { doc, dirty } = this.state;
    if (!doc || !dirty || !this.base) return;
    this.set({ saving: true });
    const result = await saveDoc(this.options.file, { base: this.base, sha256: this.sha }, doc);
    if (!result.ok) {
      this.set({ saving: false, message: result.message });
      return;
    }
    this.base = result.doc;
    this.sha = result.sha256;
    const unchanged = this.state.doc === doc;
    this.set({
      saving: false, dirty: !unchanged, message: result.merged ? "The agent changed the document; your edits were merged." : this.state.message,
      ...(unchanged ? { doc: result.doc } : {}),
      activeTabId: result.doc.tabs.some((t) => t.id === this.state.activeTabId) ? this.state.activeTabId : (result.doc.tabs[0]?.id ?? null),
    });
  }

  flush(): Promise<void> {
    return this.saver.flush();
  }
  dispose(): void {
    void this.saver.flush();
    this.saver.dispose();
  }
}
