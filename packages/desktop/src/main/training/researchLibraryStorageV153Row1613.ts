/**
 * Durable index for the research library (specs/model-lab-research-library.md): one serialized,
 * atomic JSON index under the service's private directory. The service owns admission and links;
 * this store owns only loading, validation and persistence. An unreadable index fails closed and is
 * never silently overwritten.
 */
import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  researchPaperSchema,
  RESEARCH_PAPER_MAX_PAPERS,
  type ResearchPaper,
} from "@orvlet/shared/train-and-export";
import { ensurePrivateDirectory, isErrno } from "./datasetCatalogV153Row1418Storage.js";

export class ResearchPaperStore {
  readonly #papers = new Map<string, ResearchPaper>();
  #loaded?: Promise<void>;
  #mutations: Promise<void> = Promise.resolve();
  readonly #indexPath: string;

  constructor(private readonly root: string) {
    this.#indexPath = join(root, "index.json");
  }

  paperDirectory(id: string): string {
    return join(this.root, "papers", id);
  }

  async load(): Promise<void> {
    if (!this.#loaded) this.#loaded = this.#readIndex();
    return this.#loaded;
  }

  get(id: string): ResearchPaper | undefined {
    return this.#papers.get(id);
  }

  all(): ResearchPaper[] {
    return [...this.#papers.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  get size(): number {
    return this.#papers.size;
  }

  async save(paper: ResearchPaper): Promise<void> {
    const operation = this.#mutations.then(async () => {
      this.#papers.set(paper.id, researchPaperSchema.parse(paper));
      await this.#persist();
    });
    this.#mutations = operation.catch(() => undefined);
    await operation;
  }

  async remove(id: string): Promise<void> {
    const operation = this.#mutations.then(async () => {
      this.#papers.delete(id);
      await this.#persist();
    });
    this.#mutations = operation.catch(() => undefined);
    await operation;
  }

  async #readIndex(): Promise<void> {
    await ensurePrivateDirectory(this.root);
    let content: string;
    try {
      const info = await lstat(this.#indexPath);
      if (info.isSymbolicLink() || !info.isFile() || info.size > 16 * 1024 * 1024)
        throw new Error("Research library state is not a regular bounded file.");
      content = await readFile(this.#indexPath, "utf8");
    } catch (error) {
      if (isErrno(error, "ENOENT")) return;
      throw error;
    }
    const entries = JSON.parse(content) as unknown;
    if (!Array.isArray(entries) || entries.length > RESEARCH_PAPER_MAX_PAPERS)
      throw new Error("Research library state is invalid.");
    for (const raw of entries) {
      const paper = researchPaperSchema.parse(raw);
      if (
        paper.localPdfPath &&
        resolve(paper.localPdfPath) !== resolve(join(this.paperDirectory(paper.id), "paper.pdf"))
      )
        throw new Error("Research library state points outside its app-owned paper directory.");
      this.#papers.set(paper.id, paper);
    }
  }

  async #persist(): Promise<void> {
    await ensurePrivateDirectory(this.root);
    const temp = `${this.#indexPath}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify([...this.#papers.values()]), { flag: "wx", mode: 0o600 });
    await rename(temp, this.#indexPath);
  }
}
