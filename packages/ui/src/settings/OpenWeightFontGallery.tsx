import { useState } from "react";
import { ChevronRightIcon } from "lucide-react";
import {
  OPEN_WEIGHT_FONTS,
  fontFamily,
  fontSpecimenFamily,
  importedFontIdSchema,
  type FontLibraryId,
  type ImportedFontId,
  type LocalFontLibrary,
  type OpenWeightFontId,
} from "@orvlet/shared/open-weight-fonts";
import type { AppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { importLocalFont, type LocalFont } from "@/lib/localFonts.js";

type FontField = "interfaceFont" | "codeFont";
type FontChoice = OpenWeightFontId | ImportedFontId;
const CODE_SPECIMEN = "export function multiply(a: number, b: number): number\n0123456789 != => ->";
const INTERFACE_SPECIMEN = "Clear type makes every detail easier to read.";

function FontSpecimen({ family, sans }: { family: string; sans: boolean }) {
  return (
    <p
      className="min-w-0 whitespace-pre-wrap break-words text-ui-caption leading-relaxed text-foreground"
      style={{ fontFamily: `"${family}", ${sans ? "sans-serif" : "monospace"}` }}
    >
      {sans ? INTERFACE_SPECIMEN : CODE_SPECIMEN}
    </p>
  );
}

export function OpenWeightFontGallery({
  localFaces,
  preferences,
  select,
}: {
  localFaces: readonly LocalFont[];
  preferences: AppearancePreferences;
  select: (field: FontField, value: FontChoice) => void;
}) {
  const library = usePlatform().localFonts;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const installed = new Map(localFaces.map((face) => [face.id as string, face]));
  const run = (operation: (library: LocalFontLibrary) => Promise<void>, failure: string) => {
    if (!library || pending) return;
    setPending(true);
    setError(null);
    void operation(library)
      .catch(() => setError(failure))
      .finally(() => setPending(false));
  };
  const useFont = (id: FontChoice, name: string, field: FontField) => {
    const selected = preferences[field] === id;
    const label = field === "codeFont" ? "Use for code" : "Use for interface";
    return (
      <Button
        variant="ghost"
        size="sm"
        aria-label={`${label}: ${name}`}
        disabled={selected}
        onClick={() => select(field, id)}
      >
        {selected ? (field === "codeFont" ? "Used for code" : "Used for interface") : label}
      </Button>
    );
  };
  const remove = (id: FontLibraryId, name: string) => (
    <Button
      variant="ghost"
      size="sm"
      disabled={pending}
      aria-label={`Remove ${name}`}
      onClick={() => run((service) => service.remove(id), "The font could not be removed.")}
    >
      Remove
    </Button>
  );

  return (
    <details className="group/fonts border-t border-border px-4 py-3">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-ui-base font-medium text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon
          className="size-4 shrink-0 text-foreground-subtle transition-transform group-open/fonts:rotate-90"
          aria-hidden="true"
        />
        <span>Open-weight fonts</span>
      </summary>
      {library ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() =>
              run(
                importLocalFont,
                "The font could not be imported. Choose a valid WOFF2, TTF, or OTF file up to 2 MiB.",
              )
            }
          >
            Import font file…
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={pending}
            onClick={() =>
              run((service) => service.showFolder(), "The fonts folder could not be opened.")
            }
          >
            Show fonts folder
          </Button>
          <p className="w-full text-ui-sm text-foreground-subtle">
            Import a font licensed under OFL-1.1 or Apache-2.0.
          </p>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
      <ul className="mt-3 divide-y divide-border">
        {OPEN_WEIGHT_FONTS.filter((font) => font.bundled || library).map((font) => {
          const face = installed.get(font.id);
          const sans = font.category === "Interface sans";
          const ready = font.bundled || face?.ready === true;
          return (
            <li key={font.id} className="grid gap-1 border-border py-3 first:border-t">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="text-ui-base font-medium text-foreground">{font.name}</span>
                <span className="text-ui-sm text-foreground-subtle">
                  {font.category} · {font.bundled ? "Bundled" : face ? "Installed" : "Available"}
                </span>
                <span className="rounded-full border border-border px-1.5 text-ui-sm text-foreground-subtle">
                  OFL-1.1
                </span>
              </div>
              <FontSpecimen
                family={ready ? fontFamily(font.id) : fontSpecimenFamily(font.id)}
                sans={sans}
              />
              <div className="flex flex-wrap items-center gap-1">
                {ready ? useFont(font.id, font.name, sans ? "interfaceFont" : "codeFont") : null}
                {face ? remove(face.id, font.name) : null}
                {!font.bundled && !face ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={pending}
                    aria-label={`Install ${font.name}`}
                    onClick={() =>
                      run(
                        (service) => service.install(font.id),
                        "The font could not be installed. Try again after checking your connection and local library space.",
                      )
                    }
                  >
                    Install
                  </Button>
                ) : null}
              </div>
            </li>
          );
        })}
        {localFaces.map((face) => {
          const id = importedFontIdSchema.safeParse(face.id).data;
          if (!id) return null;
          return (
            <li key={id} className="grid gap-1 py-3">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="text-ui-base font-medium text-foreground">{face.name}</span>
                <span className="text-ui-sm text-foreground-subtle">Imported · Installed</span>
              </div>
              {face.ready ? (
                <FontSpecimen family={fontFamily(id)} sans={preferences.interfaceFont === id} />
              ) : null}
              <div className="flex flex-wrap items-center gap-1">
                {face.ready ? useFont(id, face.name, "codeFont") : null}
                {face.ready ? useFont(id, face.name, "interfaceFont") : null}
                {library ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={pending}
                    aria-label={`Show ${face.name} in Finder`}
                    onClick={() =>
                      run((service) => service.reveal(id), "The font could not be shown in Finder.")
                    }
                  >
                    Show in Finder
                  </Button>
                ) : null}
                {remove(id, face.name)}
              </div>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
