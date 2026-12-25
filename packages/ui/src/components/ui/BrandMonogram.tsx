/**
 * Neutral monogram tile for a provider, model family, hub, runtime or agent that has no bundled
 * mark with a recorded source and license (specs/provider-neutral-models.md, "Brand marks and
 * monograms").
 *
 * Original artwork drawn in code: the first letter (or two letters for a two-word name) on a
 * rounded tile painted with the theme's neutral tokens. No brand colour and no imitation of any
 * mark's shape. Decorative only; the surrounding name stays the accessible label.
 */
import { cn } from "@/components/lib/utils.js";

/** Letters for a name: the initials of the first two words, or the first letter of a single word. */
export function brandMonogramLetters(name: string | null | undefined): string {
  const words = (name ?? "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.length >= 2) return `${[...words[0]!][0] ?? ""}${[...words[1]!][0] ?? ""}`.toUpperCase();
  return ([...(words[0] ?? "")][0] ?? "?").toUpperCase();
}

export function BrandMonogram({
  name,
  letters,
  className,
  framed = true,
}: {
  /** The provider, family, hub, runtime or agent name the letters come from. */
  name?: string | null;
  /** Explicit letters (one or two); overrides `name`. */
  letters?: string;
  className?: string;
  /** A library tile already supplies the frame. */
  framed?: boolean;
}) {
  const initials = [...(letters?.trim() || brandMonogramLetters(name))].slice(0, 2);
  const text = initials.join("");
  // The letters are generated content (`::before`), not a text node: a monogram inside a menu item,
  // select option or label never adds its letters to that element's text (typeahead, find, copy).
  // The outer box is a size container, so the letters scale with whatever size the caller gives it.
  return (
    <span
      data-brand-monogram={text}
      className={cn("inline-block size-full shrink-0 [container-type:size]", className)}
      aria-hidden="true"
    >
      <span
        data-brand-monogram-letters={text}
        data-brand-initial={initials[0]}
        className={cn(
          "flex size-full items-center justify-center font-sans font-semibold leading-none text-foreground-subtle select-none before:content-[attr(data-brand-monogram-letters)]",
          framed && "rounded-[23%] border border-border bg-surface",
          initials.length > 1
            ? "text-[45cqmin] @max-[18px]:text-[62cqmin] @max-[18px]:before:content-[attr(data-brand-initial)]"
            : "text-[58cqmin]",
        )}
      />
    </span>
  );
}
