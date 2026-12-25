// Parameter form fields for a recipe (specs/recipes.md, "Parameters and rendering").
import type { RecipeDefinition, RecipeValues } from "@orvlet/shared";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { Textarea } from "@/components/ui/textarea.js";

export function initialRecipeValues(recipe: RecipeDefinition): RecipeValues {
  const values: RecipeValues = {};
  for (const parameter of recipe.parameters ?? []) {
    if (parameter.default !== undefined) values[parameter.key] = parameter.default;
    else if (parameter.type === "boolean") values[parameter.key] = false;
  }
  return values;
}

export function RecipeParameterFields({
  recipe,
  values,
  onChange,
}: {
  recipe: RecipeDefinition;
  values: RecipeValues;
  onChange: (values: RecipeValues) => void;
}) {
  const parameters = recipe.parameters ?? [];
  if (parameters.length === 0) return null;
  const set = (key: string, value: string | boolean) => onChange({ ...values, [key]: value });
  return (
    <div className="space-y-3" data-testid="recipe-parameter-fields">
      {parameters.map((parameter) => {
        const id = `recipe-param-${parameter.key}`;
        const value = values[parameter.key];
        const label = (
          <label htmlFor={id} className="text-ui-sm font-medium text-foreground">
            {parameter.key}
            {parameter.required ? <span className="text-foreground-subtle"> (required)</span> : null}
          </label>
        );
        const description = parameter.description ? (
          <div className="text-ui-xs text-foreground-subtle">{parameter.description}</div>
        ) : null;
        if (parameter.type === "boolean") {
          return (
            <div key={parameter.key} className="flex items-center justify-between gap-3">
              <div>
                {label}
                {description}
              </div>
              <Switch
                id={id}
                checked={value === true || value === "true"}
                onCheckedChange={(checked) => set(parameter.key, checked)}
              />
            </div>
          );
        }
        return (
          <div key={parameter.key} className="space-y-1">
            {label}
            {description}
            {parameter.type === "select" ? (
              <Select value={typeof value === "string" ? value : ""} onValueChange={(next) => set(parameter.key, next)}>
                <SelectTrigger id={id} className="w-full">
                  <SelectValue placeholder="Choose…" />
                </SelectTrigger>
                <SelectContent>
                  {(parameter.options ?? []).map((option) => (
                    <SelectItem key={option} value={option}>
                      {option}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : parameter.type === "text" ? (
              <Textarea
                id={id}
                value={value === undefined ? "" : String(value)}
                onChange={(event) => set(parameter.key, event.target.value)}
                className="min-h-20"
              />
            ) : (
              <Input
                id={id}
                inputMode={parameter.type === "number" ? "decimal" : undefined}
                value={value === undefined ? "" : String(value)}
                onChange={(event) => set(parameter.key, event.target.value)}
                data-testid={id}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
