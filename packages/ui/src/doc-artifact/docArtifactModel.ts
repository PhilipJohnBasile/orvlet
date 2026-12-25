// Doc artifact model (specs/doc-artifact.md). Pure: parse, sanitize, edit, merge and message text.
export const DOC_MAX_TABS = 20;
export const DOC_MAX_TAB_CHARS = 200_000;
export const DOC_AGENT_MENTION = /(^|\s)@agent\b/i;

export interface DocTab {
  id: string;
  title: string;
  html: string;
}
export interface DocComment {
  id: string;
  tabId: string;
  author: "user" | "agent";
  body: string;
  parentId?: string;
  resolved?: boolean;
  sendState?: "sent" | "failed";
}
export interface DocArtifact {
  version: 1;
  id: string;
  title: string;
  tabs: DocTab[];
  comments: DocComment[];
}

const ALLOWED = new Set(["p", "h1", "h2", "h3", "ul", "ol", "li", "strong", "em", "u", "a", "br", "blockquote"]);

function escapeText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Keeps only allow-listed tags; drops attributes except a safe `href`; drops script/style content. */
export function sanitizeDocHtml(html: string): string {
  const clipped = html.slice(0, DOC_MAX_TAB_CHARS);
  const withoutBlocks = clipped.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "");
  return withoutBlocks.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>|([^<]+)|</g, (match, close, tag, attrs, text) => {
    if (text !== undefined) return text;
    if (tag === undefined) return "&lt;";
    const name = String(tag).toLowerCase();
    if (!ALLOWED.has(name)) return "";
    if (close) return `</${name}>`;
    if (name === "a") {
      const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(String(attrs));
      const value = (href?.[1] ?? href?.[2] ?? "").trim();
      return /^(https:|mailto:)/i.test(value) ? `<a href="${escapeText(value).replace(/"/g, "&quot;")}">` : "<a>";
    }
    return `<${name}${name === "br" && /\/\s*$/.test(String(attrs)) ? "/" : ""}>`;
  });
}

let counter = 0;
export function newDocId(prefix: string): string {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}-${counter}`;
}

export function createDoc(title: string): DocArtifact {
  return { version: 1, id: newDocId("doc"), title, tabs: [{ id: newDocId("tab"), title: "Tab 1", html: "<p></p>" }], comments: [] };
}

function str(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

/** Parses a document file; returns null when it is not a version 1 document. Never throws. */
export function parseDoc(text: string): DocArtifact | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.tabs)) return null;
  const id = str(record.id, 128);
  if (!id) return null;
  const tabs: DocTab[] = [];
  for (const entry of record.tabs.slice(0, DOC_MAX_TABS)) {
    const tab = entry as Record<string, unknown> | null;
    const tabId = str(tab?.id, 128);
    if (!tab || !tabId || typeof tab.html !== "string") continue;
    tabs.push({ id: tabId, title: str(tab.title, 120) ?? "Untitled", html: sanitizeDocHtml(tab.html) });
  }
  if (tabs.length === 0) return null;
  const comments: DocComment[] = [];
  for (const entry of Array.isArray(record.comments) ? record.comments : []) {
    const item = entry as Record<string, unknown> | null;
    const cid = str(item?.id, 128);
    const tabId = str(item?.tabId, 128);
    const body = str(item?.body, 4000);
    if (!item || !cid || !tabId || !body || (item.author !== "user" && item.author !== "agent")) continue;
    comments.push({
      id: cid,
      tabId,
      author: item.author,
      body,
      ...(typeof item.parentId === "string" ? { parentId: item.parentId } : {}),
      ...(item.resolved === true ? { resolved: true } : {}),
      ...(item.sendState === "sent" || item.sendState === "failed" ? { sendState: item.sendState } : {}),
    });
  }
  return { version: 1, id, title: str(record.title, 200) ?? "Untitled document", tabs, comments };
}

export function serializeDoc(doc: DocArtifact): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function addTab(doc: DocArtifact): DocArtifact {
  if (doc.tabs.length >= DOC_MAX_TABS) return doc;
  return { ...doc, tabs: [...doc.tabs, { id: newDocId("tab"), title: `Tab ${doc.tabs.length + 1}`, html: "<p></p>" }] };
}
export function renameTab(doc: DocArtifact, tabId: string, title: string): DocArtifact {
  const next = title.trim().slice(0, 120);
  return next ? { ...doc, tabs: doc.tabs.map((tab) => (tab.id === tabId ? { ...tab, title: next } : tab)) } : doc;
}
export function removeTab(doc: DocArtifact, tabId: string): DocArtifact {
  if (doc.tabs.length <= 1) return doc;
  return { ...doc, tabs: doc.tabs.filter((tab) => tab.id !== tabId), comments: doc.comments.filter((c) => c.tabId !== tabId) };
}
export function setTabHtml(doc: DocArtifact, tabId: string, html: string): DocArtifact {
  const clean = sanitizeDocHtml(html);
  return { ...doc, tabs: doc.tabs.map((tab) => (tab.id === tabId ? { ...tab, html: clean } : tab)) };
}
export function addComment(doc: DocArtifact, comment: Omit<DocComment, "id"> & { id?: string }): DocArtifact {
  const body = comment.body.trim().slice(0, 4000);
  if (!body || !doc.tabs.some((tab) => tab.id === comment.tabId)) return doc;
  return { ...doc, comments: [...doc.comments, { ...comment, body, id: comment.id ?? newDocId("c") }] };
}
export function setCommentState(doc: DocArtifact, id: string, patch: Partial<Pick<DocComment, "resolved" | "sendState">>): DocArtifact {
  return { ...doc, comments: doc.comments.map((c) => (c.id === id ? { ...c, ...patch } : c)) };
}

export function mentionsAgent(body: string): boolean {
  return DOC_AGENT_MENTION.test(body);
}

/**
 * Three-way merge after a save conflict. `base` is what the user last loaded or saved, `local` the
 * user's draft, `disk` the current file. User text is never dropped.
 */
export function mergeDocs(base: DocArtifact, local: DocArtifact, disk: DocArtifact): DocArtifact {
  const baseTabs = new Map(base.tabs.map((t) => [t.id, t]));
  const localTabs = new Map(local.tabs.map((t) => [t.id, t]));
  const extra: DocTab[] = [];
  const tabs = disk.tabs.map((diskTab) => {
    const mine = localTabs.get(diskTab.id);
    const original = baseTabs.get(diskTab.id);
    if (!mine || !original || mine.html === original.html) return diskTab;
    if (diskTab.html === original.html || diskTab.html === mine.html) return { ...diskTab, html: mine.html };
    extra.push({ id: newDocId("tab"), title: `${diskTab.title} (your edit)`.slice(0, 120), html: mine.html });
    return diskTab;
  });
  for (const mine of local.tabs) {
    if (!baseTabs.has(mine.id) && !disk.tabs.some((t) => t.id === mine.id)) tabs.push(mine);
  }
  const mine = new Map(local.comments.map((c) => [c.id, c]));
  const was = new Map(base.comments.map((c) => [c.id, c]));
  const merged = disk.comments.map((c) => {
    const own = mine.get(c.id);
    if (!own) return c;
    const resolved = own.resolved !== was.get(c.id)?.resolved ? own.resolved : c.resolved;
    return { ...c, ...(own.sendState ? { sendState: own.sendState } : {}), ...(resolved ? { resolved } : {}) };
  });
  const ids = new Set(disk.comments.map((c) => c.id));
  const comments = [...merged, ...local.comments.filter((c) => !ids.has(c.id))];
  return { ...disk, tabs: [...tabs, ...extra].slice(0, DOC_MAX_TABS), comments };
}

function plain(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

export function buildDocDraftPrompt(input: { path: string; topic: string }): string {
  return [
    `Draft a document artifact about: ${input.topic}`,
    "First ask me at most 4 short clarifying questions with the ask-the-user tool and wait for the answers.",
    `Then write the file ${input.path} with the Write tool as JSON: {"version":1,"id","title","tabs":[{"id","title","html"}],"comments":[]}.`,
    "Use only these tags in html: p h1 h2 h3 ul ol li strong em u a br blockquote.",
    'Annotate each choice you made with a comment {"id","tabId","author":"agent","body"}.',
  ].join("\n");
}

export function buildAgentCommentMessage(input: { path: string; doc: DocArtifact; comment: DocComment }): string {
  const tab = input.doc.tabs.find((t) => t.id === input.comment.tabId);
  return [
    `A comment on the document ${input.path} mentions you.`,
    `Tab: ${tab?.title ?? input.comment.tabId} (id ${input.comment.tabId})`,
    `Comment id: ${input.comment.id}`,
    `Comment: ${input.comment.body}`,
    `Tab text: ${plain(tab?.html ?? "").slice(0, 2000)}`,
    `Reply by adding a comment with author "agent" and parentId "${input.comment.id}" to ${input.path}.`,
    "If the comment asks for a change, edit that tab's html in the same file and say in the reply what you changed.",
    "Write the file with your normal Edit or Write tool; do not change other tabs or the user's comments.",
  ].join("\n");
}
