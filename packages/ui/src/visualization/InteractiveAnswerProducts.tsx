import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { useHtmlWidgetScope } from "./HtmlWidgetBlock.js";
import { AnswerFollowUpTargetContext, ANSWER_FOLLOW_UP_MESSAGES, type AnswerFollowUpOutcome } from "./InteractiveAnswerFollowUp.js";
import { useAnswerInteractionState } from "./InteractiveAnswerState.js";
import {
  STOCK_LABEL,
  bestOffer,
  buyingGuideMarkdown,
  checkConstraint,
  effectiveConstraints,
  formatMoney,
  moreLikeThisDraft,
  offerConflicts,
  offerStatuses,
  variantText,
  type Product,
  type ProductConstraint,
  type ProductsComponent,
  type ProductsState,
} from "./interactiveAnswerProductsModel.js";
import { useProjectImage } from "./useProjectImage.js";

// Shopping research card (specs/shopping-research.md). Constraints are re-checked locally on every
// change; feedback stays in this view; More like this only drafts a message; the buying guide is saved
// only on the explicit click. No purchase, merchant contact, link fetch or offer refresh exists.

const RESULT_TEXT = { pass: "Meets", fail: "Does not meet", unknown: "Unknown" } as const;
const fieldClass = "w-28 min-w-0 rounded-md border border-input-border bg-input px-2 py-1 text-ui-sm text-foreground";

function ProductImage({ path, alt }: { path: string; alt: string }) {
  const url = useProjectImage(path);
  return url ? (
    <img src={url} alt={alt} className="h-16 w-16 shrink-0 rounded object-cover" />
  ) : (
    <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded border border-dashed border-border text-center text-ui-xs text-foreground-subtle">
      {url === null ? "No image" : "…"}
    </div>
  );
}

function ConstraintEditor({ constraint, onChange }: { constraint: ProductConstraint; onChange: (change: { value?: string | number; from?: string; to?: string }) => void }) {
  const [draft, setDraft] = useState(constraint.kind === "max-price" ? String(constraint.value) : constraint.kind === "dates" ? "" : constraint.value);
  useEffect(() => {
    if (constraint.kind === "max-price") setDraft(String(constraint.value));
    else if (constraint.kind !== "dates") setDraft(constraint.value);
  }, [constraint]);
  if (constraint.kind === "dates")
    return (
      <span className="flex flex-wrap items-center gap-1">
        <input type="date" className={fieldClass} aria-label={`${constraint.label} from`} value={constraint.from} onChange={(event) => onChange({ from: event.target.value })} />
        <input type="date" className={fieldClass} aria-label={`${constraint.label} to`} value={constraint.to} onChange={(event) => onChange({ to: event.target.value })} />
      </span>
    );
  return (
    <input
      className={fieldClass}
      aria-label={constraint.label}
      inputMode={constraint.kind === "max-price" ? "decimal" : "text"}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => onChange({ value: constraint.kind === "max-price" ? Number(draft) : draft })}
      onKeyDown={(event) => {
        if (event.key === "Enter") onChange({ value: constraint.kind === "max-price" ? Number(draft) : draft });
        if (event.key === "Escape") event.stopPropagation();
      }}
    />
  );
}

function ProductRow({
  product,
  constraints,
  now,
  state,
  set,
  onMoreLikeThis,
  canDraft,
}: {
  product: Product;
  constraints: ProductConstraint[];
  now: number;
  state: ProductsState;
  set: (change: (current: ProductsState) => ProductsState) => void;
  onMoreLikeThis: (product: Product) => void;
  canDraft: boolean;
}) {
  const statuses = offerStatuses(product, constraints, now);
  const price = constraints.find((constraint) => constraint.kind === "max-price");
  const best = bestOffer(statuses, price?.kind === "max-price" ? price.currency : undefined);
  const results = constraints.map((constraint) => ({ constraint, result: checkConstraint(product, constraint, statuses) }));
  const conflicts = offerConflicts(statuses);
  const rejected = state.rejected?.includes(product.id) ?? false;
  const shortlisted = state.shortlisted?.includes(product.id) ?? false;
  const meets = results.every((entry) => entry.result === "pass");
  return (
    <li
      className={cn("flex flex-col gap-2 rounded-lg border border-border p-3", rejected && "opacity-60")}
      data-product={product.id}
      data-product-meets={meets ? "all" : results.some((entry) => entry.result === "fail") ? "fail" : "unknown"}
      data-product-rejected={rejected ? "true" : "false"}
      data-product-shortlisted={shortlisted ? "true" : "false"}
    >
      <div className="flex gap-3">
        {product.image ? <ProductImage path={product.image.path} alt={product.image.alt} /> : null}
        <div className="min-w-0 flex-1">
          <h4 className="break-words text-ui-base font-medium">
            {product.brand ? `${product.brand} ` : ""}
            {product.name}
          </h4>
          <p className="text-ui-xs text-foreground-subtle" data-product-variant>
            Exact variant: {variantText(product) || "not stated"}
          </p>
          <p className="text-ui-caption">
            {best ? `Best current offer: ${formatMoney(best.total ?? best.price, best.currency)} at ${best.retailer}` : "No current offer to compare"}
          </p>
        </div>
      </div>
      {results.length ? (
        <ul className="flex flex-wrap gap-2 text-ui-xs" aria-label="Requirements">
          {results.map(({ constraint, result }) => (
            <li key={constraint.id} className="rounded border border-border px-1.5 py-0.5" data-constraint={constraint.id} data-result={result}>
              {constraint.label}: {RESULT_TEXT[result]}
            </li>
          ))}
        </ul>
      ) : null}
      <table className="w-full text-left text-ui-xs">
        <caption className="sr-only">Offers for {product.name}</caption>
        <thead>
          <tr className="text-foreground-subtle">
            <th scope="col" className="py-1 pr-2 font-normal">Retailer</th>
            <th scope="col" className="py-1 pr-2 font-normal">Price</th>
            <th scope="col" className="py-1 pr-2 font-normal">Stock</th>
            <th scope="col" className="py-1 pr-2 font-normal">Checked</th>
            <th scope="col" className="py-1 font-normal">Source</th>
          </tr>
        </thead>
        <tbody>
          {statuses.map(({ offer, stale }) => (
            <tr key={offer.id} className={cn("border-t border-border/50 align-top", stale.length && "text-foreground-subtle")} data-offer={offer.id} data-offer-stale={stale.length ? "true" : "false"}>
              <td className="py-1 pr-2">{offer.retailer}</td>
              <td className="py-1 pr-2">
                {formatMoney(offer.price, offer.currency)}
                {offer.total !== undefined ? ` (total ${formatMoney(offer.total, offer.currency)})` : ""}
              </td>
              <td className="py-1 pr-2">{STOCK_LABEL[offer.stock]}</td>
              <td className="py-1 pr-2">
                {offer.checkedAt}
                {offer.dates ? ` · for ${offer.dates.from} to ${offer.dates.to}` : ""}
                {stale.length ? <span className="block">Stale: {stale.join("; ")}</span> : null}
              </td>
              <td className="break-all py-1">{offer.url ?? "No link"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {product.offers.length === 0 ? <p className="text-ui-xs text-foreground-subtle">No offers found.</p> : null}
      {conflicts.length ? (
        <p className="text-ui-xs" data-product-conflicts>
          {conflicts.join(" ")}
        </p>
      ) : null}
      {product.missing?.length ? <p className="text-ui-xs text-foreground-subtle">Missing facts: {product.missing.join("; ")}</p> : null}
      <div className="flex flex-wrap gap-1">
        <Button
          size="xs"
          variant={shortlisted ? "secondary" : "outline"}
          aria-pressed={shortlisted}
          disabled={rejected}
          onClick={() =>
            set((current) => ({
              ...current,
              shortlisted: shortlisted ? (current.shortlisted ?? []).filter((id) => id !== product.id) : [...(current.shortlisted ?? []), product.id],
            }))
          }
        >
          {shortlisted ? "Shortlisted" : "Shortlist"}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          aria-pressed={rejected}
          onClick={() =>
            set((current) => ({
              ...current,
              rejected: rejected ? (current.rejected ?? []).filter((id) => id !== product.id) : [...(current.rejected ?? []), product.id],
              shortlisted: (current.shortlisted ?? []).filter((id) => id !== product.id),
            }))
          }
        >
          {rejected ? "Undo not interested" : "Not interested"}
        </Button>
        {canDraft && !rejected ? (
          <Button size="xs" variant="ghost" onClick={() => onMoreLikeThis(product)}>
            More like this
          </Button>
        ) : null}
      </div>
    </li>
  );
}

export function AnswerProducts({ component, stateKey }: { component: ProductsComponent; stateKey: string }) {
  const [interaction, update] = useAnswerInteractionState(stateKey);
  const state: ProductsState = interaction.products ?? {};
  const set = useCallback(
    (change: (current: ProductsState) => ProductsState) => update((current) => ({ ...current, products: change(current.products ?? {}) })),
    [update],
  );
  const target = useContext(AnswerFollowUpTargetContext);
  const scope = useHtmlWidgetScope();
  const platform = useOptionalPlatform();
  const [status, setStatus] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [now] = useState(() => Date.now());
  const constraints = effectiveConstraints(component, state);
  const rejectedCount = state.rejected?.length ?? 0;
  const shown = component.products.filter((product) => state.showRejected || !state.rejected?.includes(product.id));
  const reference = useProjectImage(component.reference?.path);
  const canDraft = Boolean(target && scope?.responseKey);

  const moreLikeThis = async (product: Product) => {
    if (!target || !scope?.responseKey || pending) return;
    setPending(true);
    let outcome: AnswerFollowUpOutcome = "unavailable";
    try {
      outcome = await target.prepare({
        workspaceKey: scope.workspaceKey,
        sessionId: scope.taskId,
        responseKey: scope.responseKey,
        componentId: component.id,
        text: moreLikeThisDraft(component, state, product),
      });
    } catch {
      logger.warn("[products] the More like this draft was not placed");
    }
    if (!mounted.current) return;
    setPending(false);
    setStatus(ANSWER_FOLLOW_UP_MESSAGES[outcome]);
  };

  const saveGuide = async () => {
    if (!platform?.saveFile) {
      setStatus("Saving files is not available here.");
      return;
    }
    const text = buyingGuideMarkdown(component, state, now);
    const bytes = new TextEncoder().encode(text);
    const result = await platform
      .saveFile({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, suggestedName: `${component.title.replace(/[^\p{L}\p{N} _-]+/gu, "").trim().slice(0, 60) || "buying-guide"}.md` })
      .catch(() => ({ success: false as const, error: "The file could not be saved." }));
    if (!mounted.current) return;
    setStatus(result.success ? `Buying guide saved${"path" in result && result.path ? ` to ${result.path}` : ""}.` : "canceled" in result && result.canceled ? "Not saved." : `Not saved: ${"error" in result ? result.error ?? "unknown error" : "unknown error"}`);
  };

  return (
    <div className="flex flex-col gap-3" data-products-query-at={component.queryAt}>
      <p className="text-ui-xs text-foreground-subtle">
        Offers researched {component.queryAt}, as quoted by each source; not refreshed. Selecting or shortlisting does not buy anything, and nothing is shared with a merchant.
      </p>
      {component.reference ? (
        <div className="flex items-center gap-2 text-ui-xs text-foreground-subtle" data-products-reference>
          {reference ? <img src={reference} alt={component.reference.alt} className="h-12 w-12 rounded object-cover" /> : null}
          <span>Visual reference: {component.reference.alt}. Requirements below are checked from product facts, not from appearance.</span>
        </div>
      ) : null}
      {constraints.length ? (
        <section className="flex flex-col gap-1" aria-label="Your requirements">
          <h4 className="text-ui-sm font-medium">Your requirements</h4>
          <ul className="flex flex-col gap-1">
            {constraints.map((constraint) => (
              <li key={constraint.id} className="flex flex-wrap items-center gap-2 text-ui-caption" data-requirement={constraint.id}>
                <span className="min-w-24">{constraint.label}</span>
                <ConstraintEditor
                  constraint={constraint}
                  onChange={(change) =>
                    set((current) => ({ ...current, constraints: { ...current.constraints, [constraint.id]: { ...current.constraints?.[constraint.id], ...change } } }))
                  }
                />
                {constraint.kind === "max-price" ? <span className="text-foreground-subtle">{constraint.currency}</span> : null}
              </li>
            ))}
          </ul>
          <p className="text-ui-xs text-foreground-subtle">Changing a requirement re-checks every product here; offers for other dates become stale.</p>
        </section>
      ) : null}
      <ul className="flex flex-col gap-2" aria-label="Products">
        {shown.map((product) => (
          <ProductRow
            key={product.id}
            product={product}
            constraints={constraints}
            now={now}
            state={state}
            set={set}
            onMoreLikeThis={(entry) => void moreLikeThis(entry)}
            canDraft={canDraft}
          />
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        {rejectedCount ? (
          <Button size="xs" variant="ghost" onClick={() => set((current) => ({ ...current, showRejected: !current.showRejected }))}>
            {state.showRejected ? "Hide not interested" : `Show not interested (${rejectedCount})`}
          </Button>
        ) : null}
        <Button size="xs" variant="outline" onClick={() => void saveGuide()}>
          Save buying guide…
        </Button>
        <span className="text-ui-xs text-foreground-subtle" role="status" data-products-status>
          {pending ? "Preparing the draft…" : status ?? ""}
        </span>
      </div>
    </div>
  );
}
