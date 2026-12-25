import { importedFontIdSchema, openWeightFont } from "@orvlet/shared/open-weight-fonts";
import type { LocalFont } from "@/lib/localFonts.js";

export function appearanceFontOptions(
  builtIns: readonly string[],
  selected: string,
  localFaces: readonly LocalFont[],
  legacyLabel: (id: string) => string,
): { id: string; label: string; disabled?: boolean }[] {
  const options = builtIns.flatMap<{ id: string; label: string; disabled?: boolean }>((id) => {
    const catalog = openWeightFont(id);
    const ready = catalog?.bundled || localFaces.some((face) => face.id === id && face.ready);
    if (!catalog || id === "cascadia-code")
      return [{ id, label: ready ? (catalog?.name ?? legacyLabel(id)) : legacyLabel(id) }];
    if (ready) return [{ id, label: catalog.name }];
    return id === selected ? [{ id, label: `${catalog.name} (unavailable)`, disabled: true }] : [];
  });
  for (const face of localFaces) {
    if (face.ready && importedFontIdSchema.safeParse(face.id).success)
      options.push({ id: face.id, label: face.name });
  }
  if (
    importedFontIdSchema.safeParse(selected).success &&
    !options.some((option) => option.id === selected)
  ) {
    options.push({ id: selected, label: "Imported font (unavailable)", disabled: true });
  }
  return options;
}
