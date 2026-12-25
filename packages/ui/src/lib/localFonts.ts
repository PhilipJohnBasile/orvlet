import {
  fontFamily,
  type FontLibraryEntry,
  type FontLibraryId,
  type LocalFontLibrary,
} from "@orvlet/shared/open-weight-fonts";

export const LOCAL_FONTS_CHANGED = "orvlet:local-fonts-changed";
export type LocalFont = FontLibraryEntry & { ready: boolean };

export async function loadFontFace(
  family: string,
  base64: string,
  weight = "400",
): Promise<FontFace> {
  const data = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  return new FontFace(family, data, { weight }).load();
}

export async function importLocalFont(library: LocalFontLibrary): Promise<void> {
  const candidate = await library.pickImport();
  if (!candidate) return;
  try {
    await loadFontFace("Orvlet import validation", candidate.data);
  } catch {
    await library.finishImport(candidate.token, false);
    throw new Error("This font could not be read. Choose a valid WOFF2, TTF, or OTF file.");
  }
  await library.finishImport(candidate.token, true);
}

/** A window's projection of the Main-owned library. Bytes never go into settings or localStorage. */
export class FontLibraryProjection {
  private revision = 0;
  private faces = new Map<FontLibraryId, FontFace>();
  private listeners = new Set<() => void>();
  private snapshot: readonly LocalFont[] = [];

  constructor(
    private readonly fontSet: () => Pick<FontFaceSet, "add" | "delete">,
    private readonly notify: () => void,
    private readonly load = loadFontFace,
  ) {}

  getSnapshot = () => this.snapshot;
  hasFace = (id: string) => this.faces.has(id as FontLibraryId);
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private publish(entries: readonly FontLibraryEntry[]): void {
    this.snapshot = entries.map((entry) => ({ ...entry, ready: this.faces.has(entry.id) }));
    this.notify();
    for (const listener of this.listeners) listener();
  }

  connect(library: LocalFontLibrary, onError: (error: unknown) => void): () => void {
    const refresh = () => {
      void this.reconcile(library).catch(onError);
    };
    const dispose = library.onChange(refresh);
    refresh();
    return () => {
      dispose();
      ++this.revision;
      for (const face of this.faces.values()) this.fontSet().delete(face);
      this.faces.clear();
      this.publish([]);
    };
  }

  async reconcile(library: LocalFontLibrary): Promise<void> {
    const revision = ++this.revision;
    const entries = await library.list();
    if (revision !== this.revision) return;
    const ids = new Set(entries.map(({ id }) => id));
    for (const [id, face] of this.faces) {
      if (ids.has(id)) continue;
      this.fontSet().delete(face);
      this.faces.delete(id);
    }
    this.publish(entries);
    for (const { id, weight } of entries) {
      if (this.faces.has(id)) continue;
      const face = await (async () => {
        try {
          const bytes = await library.read(id);
          return bytes ? await this.load(fontFamily(id), bytes, weight) : null;
        } catch {
          return null;
        }
      })();
      if (revision !== this.revision) return;
      if (face) {
        this.fontSet().add(face);
        this.faces.set(id, face);
        this.publish(entries);
      }
    }
  }
}

export const localFonts = new FontLibraryProjection(
  () => document.fonts,
  () => window.dispatchEvent(new Event(LOCAL_FONTS_CHANGED)),
);
