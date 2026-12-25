import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export function ForgePullRequestChoice<T extends string>({ label, testId, value, onChange, options }: {
  label: string;
  testId: string;
  value: T;
  onChange: (value: T) => void;
  options: readonly { value: T; label: string; available?: boolean }[];
}) {
  const choices = options.filter(option => option.available !== false);
  return (
    <Select value={value} onValueChange={next => {
      const match = choices.find(option => option.value === next);
      if (match) onChange(match.value);
    }}>
      <SelectTrigger aria-label={label} data-testid={testId}><SelectValue /></SelectTrigger>
      <SelectContent>
        {choices.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}
