import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import {
  createBrowserShortcut,
  DEFAULT_BROWSER_SHORTCUTS,
  isValidBrowserShortcut,
  normalizeShortcutUrl,
  type BrowserShortcut,
  type BrowserShortcutInput,
} from "@orvlet/shared";
import { createServiceLogger } from "../logger/serviceLogger.js";

const log = createServiceLogger("browser-shortcuts");

export interface IBrowserShortcutsService {
  getShortcuts(): Promise<BrowserShortcut[]>;
  addShortcut(input: BrowserShortcutInput): Promise<BrowserShortcut>;
  updateShortcut(id: string, updates: Partial<BrowserShortcutInput>): Promise<BrowserShortcut>;
  removeShortcut(id: string): Promise<boolean>;
  resetToDefaults(): Promise<BrowserShortcut[]>;
}

export class BrowserShortcutsService implements IBrowserShortcutsService {
  private readonly storageFilePath: string;
  private memoryCache: BrowserShortcut[] | null = null;
  private loadPromise: Promise<BrowserShortcut[]> | null = null;

  constructor(options?: { storageFilePath?: string; home?: string }) {
    if (options?.storageFilePath) {
      this.storageFilePath = options.storageFilePath;
    } else {
      const home = options?.home || process.env.HOME || process.env.USERPROFILE || "";
      this.storageFilePath = join(home, ".orvlet", "browser-shortcuts.json");
    }
  }

  async getShortcuts(): Promise<BrowserShortcut[]> {
    if (this.memoryCache !== null) {
      return [...this.memoryCache];
    }
    if (this.loadPromise) {
      return this.loadPromise;
    }

    this.loadPromise = this.loadFromDisk();
    try {
      this.memoryCache = await this.loadPromise;
      return [...this.memoryCache];
    } finally {
      this.loadPromise = null;
    }
  }

  async addShortcut(input: BrowserShortcutInput): Promise<BrowserShortcut> {
    const list = await this.getShortcuts();
    const created = createBrowserShortcut(input);
    list.unshift(created);
    this.memoryCache = list;
    await this.persistToDisk(list);
    return created;
  }

  async updateShortcut(
    id: string,
    updates: Partial<BrowserShortcutInput>,
  ): Promise<BrowserShortcut> {
    const list = await this.getShortcuts();
    const index = list.findIndex((s) => s.id === id);
    if (index === -1) {
      throw new Error(`Browser shortcut with id "${id}" not found`);
    }
    const current = list[index];
    if (!current) {
      throw new Error(`Browser shortcut with id "${id}" not found`);
    }

    const updatedTitle = updates.title !== undefined ? updates.title.trim() : current.title;
    if (!updatedTitle) {
      throw new Error("Browser shortcut title cannot be empty");
    }

    const updatedUrl =
      updates.url !== undefined ? normalizeShortcutUrl(updates.url) : current.url;
    if (!updatedUrl) {
      throw new Error("Browser shortcut URL cannot be empty");
    }

    const updated: BrowserShortcut = {
      id: current.id,
      title: updatedTitle,
      url: updatedUrl,
      description:
        updates.description !== undefined ? updates.description.trim() || undefined : current.description,
      category:
        updates.category !== undefined ? updates.category.trim() || "General" : current.category,
      icon: updates.icon !== undefined ? updates.icon.trim() || undefined : current.icon,
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString(),
    };

    list[index] = updated;
    this.memoryCache = list;
    await this.persistToDisk(list);
    return updated;
  }

  async removeShortcut(id: string): Promise<boolean> {
    const list = await this.getShortcuts();
    const nextList = list.filter((s) => s.id !== id);
    if (nextList.length === list.length) {
      return false;
    }
    this.memoryCache = nextList;
    await this.persistToDisk(nextList);
    return true;
  }

  async resetToDefaults(): Promise<BrowserShortcut[]> {
    const defaults = [...DEFAULT_BROWSER_SHORTCUTS];
    this.memoryCache = defaults;
    await this.persistToDisk(defaults);
    return [...defaults];
  }

  private async loadFromDisk(): Promise<BrowserShortcut[]> {
    try {
      const content = await fs.readFile(this.storageFilePath, "utf8");
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        const valid = parsed.filter(isValidBrowserShortcut);
        if (valid.length > 0) {
          return valid;
        }
      }
    } catch {
      // Missing file or invalid JSON: fall back to built-ins
    }
    return [...DEFAULT_BROWSER_SHORTCUTS];
  }

  private async persistToDisk(shortcuts: BrowserShortcut[]): Promise<void> {
    try {
      await fs.mkdir(dirname(this.storageFilePath), { recursive: true });
      await fs.writeFile(
        this.storageFilePath,
        JSON.stringify(shortcuts, null, 2),
        "utf8",
      );
    } catch (error) {
      log.error?.("Failed to persist browser shortcuts to disk", { error });
    }
  }
}
