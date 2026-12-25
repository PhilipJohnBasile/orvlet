// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import type { Dispatch, SetStateAction } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";

export interface ImageLoRAChoice {
  path: string;
  scale: string;
}

/** Local LoRA files for an image run, each with its scale (up to four). */
export function ImageLoRAList({ loras, setLoRAs, disabled, picking, canPick, onChoose }: {
  loras: ImageLoRAChoice[];
  setLoRAs: Dispatch<SetStateAction<ImageLoRAChoice[]>>;
  disabled: boolean;
  picking: boolean;
  canPick: boolean;
  onChoose: () => void;
}) {
  return (
    <div className="space-y-2" data-testid="images-loras">
      <Button type="button" variant="outline" size="sm" data-testid="images-choose-loras"
        disabled={disabled || picking || !canPick} onClick={onChoose}>
        {picking ? "Choosing…" : "Choose LoRA files…"}
      </Button>
      <p className="text-ui-xs text-foreground-subtle">Up to four local safetensors files; no adapters are downloaded.</p>
      {loras.map((lora, index) => <div key={lora.path} className="flex items-center gap-2" data-testid="images-lora">
        <span className="min-w-0 flex-1 truncate font-mono text-ui-sm" title={lora.path}>{lora.path}</span>
        <Input aria-label={`LoRA ${index + 1} scale`} data-testid="images-lora-scale" className="w-24"
          disabled={disabled} inputMode="decimal" value={lora.scale}
          onChange={(event) => setLoRAs((previous) => previous.map((item, position) => position === index ? { ...item, scale: event.target.value } : item))} />
        <Button type="button" size="sm" variant="ghost" aria-label={`Remove LoRA ${index + 1}`}
          disabled={disabled} onClick={() => setLoRAs((previous) => previous.filter((_, position) => position !== index))}>Remove</Button>
      </div>)}
    </div>
  );
}
