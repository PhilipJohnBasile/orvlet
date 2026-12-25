// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { cn } from "@/components/lib/utils.js";
import { DropdownMenuSeparator } from "@/components/ui/dropdown-menu.js";
import { useChatReadingStore, type StreamingFollowMode } from "@/store/chatReadingStore.js";
import type { ComposerSize, MessageOrder } from "@/v4/chatReadingSettings.js";

export const TID_CHAT_READING = "chat-reading-settings";

const WIDTHS: ReadonlyArray<{ value: string; shortLabel: string; label: string }> = [
  { value: "default", shortLabel: "Auto", label: "Default" },
  { value: "70", shortLabel: "70ch", label: "Narrow (70 characters)" },
  { value: "100", shortLabel: "100ch", label: "Medium (100 characters)" },
  { value: "130", shortLabel: "130ch", label: "Wide (130 characters)" },
  { value: "fit", shortLabel: "Full", label: "Fit to pane" },
];
const TRIGGERS = [0.8, 0.9, 0.95];
const SETTLES = [0.4, 0.55, 0.7];

function MenuSegmentBar<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string; title?: string }>;
  onChange: (next: T) => void;
}) {
  return (
    <div className="space-y-1.5 px-1">
      <div className="text-ui-xs font-medium text-foreground-subtlest">
        {label}
      </div>
      <div
        role="radiogroup"
        aria-label={label}
        className="grid gap-0.5 rounded-lg bg-surface p-0.5"
        style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
      >
        {options.map((option) => {
          const active = option.value === value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={active}
              title={option.title ?? option.label}
              onClick={() => onChange(option.value)}
              className={cn(
                "flex h-7 items-center justify-center rounded-md px-1.5 text-ui-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                active
                  ? "bg-background text-foreground shadow-xs"
                  : "text-foreground-subtle hover:text-foreground",
              )}
            >
              <span className="truncate">{option.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Chat reading settings in the chat menu: message order, composer size, reading width and streaming follow (rows 2085, 2086). */
export function ChatReadingMenuSection() {
  const { reading, streamingFollow, streamingStep, update } = useChatReadingStore();
  const width = String(reading.readingWidth);
  const widthValue = WIDTHS.some((option) => option.value === width) ? width : "default";
  return (
    <div data-testid={TID_CHAT_READING} className="space-y-3 pt-1">
      <DropdownMenuSeparator />
      <MenuSegmentBar<ComposerSize>
        label="Composer size"
        value={reading.composerSize}
        options={[
          { value: "compact", label: "Compact" },
          { value: "comfortable", label: "Comfortable" },
          { value: "tall", label: "Tall" },
        ]}
        onChange={(value) => update({ reading: { ...reading, composerSize: value } })}
      />
      <MenuSegmentBar
        label="Reading width"
        value={widthValue}
        options={WIDTHS.map((option) => ({
          value: option.value,
          label: option.shortLabel,
          title: option.label,
        }))}
        onChange={(value) =>
          update({
            reading: {
              ...reading,
              readingWidth: value === "default" || value === "fit" ? value : Number(value),
            },
          })
        }
      />
      <MenuSegmentBar<MessageOrder>
        label="Message order"
        value={reading.messageOrder}
        options={[
          { value: "oldest-first", label: "Oldest first" },
          { value: "newest-first", label: "Newest first" },
        ]}
        onChange={(value) => update({ reading: { ...reading, messageOrder: value } })}
      />
      <MenuSegmentBar<"show" | "hide">
        label="Tool calls"
        value={reading.hideToolCalls ? "hide" : "show"}
        options={[
          { value: "show", label: "Show", title: "Show intermediate tool calls" },
          {
            value: "hide",
            label: "Hide",
            title: "Hide intermediate tool calls (keeps replies, visuals, and approvals)",
          },
        ]}
        onChange={(value) => update({ reading: { ...reading, hideToolCalls: value === "hide" } })}
      />
      <MenuSegmentBar<StreamingFollowMode>
        label="While a reply streams"
        value={streamingFollow}
        options={[
          { value: "continuous", label: "Follow continuously" },
          { value: "window-steps", label: "Window steps" },
        ]}
        onChange={(value) => update({ streamingFollow: value })}
      />
      {streamingFollow === "window-steps" ? (
        <div className="space-y-2.5 border-t border-border/60 pt-2">
          <MenuSegmentBar
            label="Step trigger point"
            value={String(streamingStep.triggerFraction)}
            options={TRIGGERS.map((value) => ({
              value: String(value),
              label: `${Math.round(value * 100)}%`,
              title: `${Math.round(value * 100)}% down the pane`,
            }))}
            onChange={(value) =>
              update({ streamingStep: { ...streamingStep, triggerFraction: Number(value) } })
            }
          />
          <MenuSegmentBar
            label="Step settle point"
            value={String(streamingStep.settleFraction)}
            options={SETTLES.map((value) => ({
              value: String(value),
              label: `${Math.round(value * 100)}%`,
              title: `${Math.round(value * 100)}% down the pane`,
            }))}
            onChange={(value) =>
              update({ streamingStep: { ...streamingStep, settleFraction: Number(value) } })
            }
          />
        </div>
      ) : null}
    </div>
  );
}
