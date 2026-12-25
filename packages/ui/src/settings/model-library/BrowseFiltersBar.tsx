/**
 * Filter controls for Model library → Browse: author, task, sort, size, hardware fit toggles, and context window.
 */
import { macMemoryTierGB } from "@orvlet/shared";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { EstimateContextSelect } from "./EstimateContextSelect.js";
import type { EstimateContext, SizeFilter } from "./modelLibraryShared.js";
import type { BrowseSortOrder, BrowseTaskFilter } from "./browseDiscovery.js";

const TASKS: ReadonlyArray<{ value: BrowseTaskFilter; label: string }> = [
  { value: "any", label: "Any task" },
  { value: "text-generation", label: "Text generation" },
  { value: "image-text-to-text", label: "Image and text" },
  { value: "feature-extraction", label: "Embeddings" },
];

const SORTS: ReadonlyArray<{ value: BrowseSortOrder; label: string }> = [
  { value: "downloads", label: "Most downloaded" },
  { value: "likes", label: "Most liked" },
  { value: "trendingScore", label: "Trending" },
  { value: "lastModified", label: "Recently updated" },
];

const SIZES: ReadonlyArray<{ value: SizeFilter; label: string }> = [
  { value: "any", label: "Any size" },
  { value: "2", label: "Up to 2 GB" },
  { value: "8", label: "Up to 8 GB" },
  { value: "32", label: "Up to 32 GB" },
];

export function BrowseFiltersBar({
  author,
  onAuthorChange,
  task,
  onTaskChange,
  sort,
  onSortChange,
  size,
  onSizeChange,
  fitsOnly,
  onFitsOnlyChange,
  quantizedOnly,
  onQuantizedOnlyChange,
  recommended,
  onRecommendedChange,
  memoryTotalBytes,
  estimateContext,
  onEstimateContextChange,
}: {
  author: string;
  onAuthorChange: (value: string) => void;
  task: BrowseTaskFilter;
  onTaskChange: (value: BrowseTaskFilter) => void;
  sort: BrowseSortOrder;
  onSortChange: (value: BrowseSortOrder) => void;
  size: SizeFilter;
  onSizeChange: (value: SizeFilter) => void;
  fitsOnly: boolean;
  onFitsOnlyChange: (value: boolean) => void;
  quantizedOnly: boolean;
  onQuantizedOnlyChange: (value: boolean) => void;
  recommended: boolean;
  onRecommendedChange: (value: boolean) => void;
  memoryTotalBytes: number | undefined;
  estimateContext: EstimateContext;
  onEstimateContextChange: (context: EstimateContext) => void;
}) {
  const memoryTier = macMemoryTierGB(memoryTotalBytes);
  return (
    <>
      <div className="grid grid-cols-1 gap-2 @md/browse-search:grid-cols-2 @2xl/browse-search:grid-cols-[minmax(min(10rem,100%),1.15fr)_minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,0.85fr)]">
        <Input
          value={author}
          onChange={(event) => onAuthorChange(event.target.value)}
          placeholder="Author (mlx-community)"
          aria-label="Author"
          className="w-full min-w-0 @md/browse-search:col-span-2 @2xl/browse-search:col-span-1"
        />
        <Select value={task} onValueChange={(value) => onTaskChange(value as BrowseTaskFilter)}>
          <SelectTrigger aria-label="Task" className="w-full min-w-0 justify-between" data-testid="model-library-task">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TASKS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={sort} onValueChange={(value) => onSortChange(value as BrowseSortOrder)}>
          <SelectTrigger aria-label="Sort" className="w-full min-w-0 justify-between">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SORTS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={size} onValueChange={(value) => onSizeChange(value as SizeFilter)}>
          <SelectTrigger aria-label="Size" className="w-full min-w-0 justify-between">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SIZES.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border/60 pt-2.5">
        <label className="flex items-center gap-2 text-ui-sm text-foreground">
          <Checkbox
            checked={fitsOnly}
            onCheckedChange={(checked) => onFitsOnlyChange(checked === true)}
            data-testid="model-library-fits"
          />
          <span>Fits this Mac</span>
          {memoryTier !== undefined ? (
            <span className="text-ui-xs text-foreground-subtle">({memoryTier} GB)</span>
          ) : null}
        </label>
        <label className="flex items-center gap-2 text-ui-sm text-foreground">
          <Checkbox
            checked={quantizedOnly}
            onCheckedChange={(checked) => onQuantizedOnlyChange(checked === true)}
            data-testid="model-library-quantized"
          />
          Quantized only
        </label>
        <label className="flex items-center gap-2 text-ui-sm text-foreground">
          <Checkbox
            checked={recommended}
            onCheckedChange={(checked) => onRecommendedChange(checked === true)}
            data-testid="model-library-recommended"
          />
          Recommended for this Mac
        </label>
        <EstimateContextSelect value={estimateContext} onChange={onEstimateContextChange} className="ml-auto" />
      </div>
    </>
  );
}
