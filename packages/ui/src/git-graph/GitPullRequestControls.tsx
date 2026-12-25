// Small segmented buttons of the Pull requests view (specs/github-review-inbox.md).
import { Button } from "@/components/ui/button.js";

export function SelectionButton({
  label,
  selected,
  onSelect,
}: {
  label: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <Button
      role="tab"
      size="sm"
      variant={selected ? "secondary" : "ghost"}
      aria-selected={selected}
      onClick={onSelect}
    >
      {label}
    </Button>
  );
}

export function LayoutButton({
  label,
  selected,
  onSelect,
}: {
  label: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <Button
      size="sm"
      variant={selected ? "secondary" : "ghost"}
      aria-pressed={selected}
      onClick={onSelect}
    >
      {label}
    </Button>
  );
}
