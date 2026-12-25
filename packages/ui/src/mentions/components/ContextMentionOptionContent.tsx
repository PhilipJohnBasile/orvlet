import { MessagesSquare } from "lucide-react";
import { FileDisplayInline } from "@/lib/fileDisplay.js";
import type { MentionItem } from "@/mentions/mentionTypes.js";

export function ContextMentionOptionContent({
  item,
  workspacePath,
}: {
  item: MentionItem;
  workspacePath: string;
}) {
  return item.category === "files" ? (
    <FileDisplayInline
      path={item.data?.path ?? item.data?.relativePath ?? item.value}
      options={{
        basePath: workspacePath,
        // Only give here file/directory by kind, let fileDisplay Continue rendering according to the file and folder icons;
        // whiteboard Non-document class candidates should not be concealed as a document path.
        kind:
          item.data?.kind === "file" || item.data?.kind === "directory"
            ? item.data.kind
            : undefined,
        showFilePath: true,
      }}
    />
  ) : (
    <span className="min-w-0 flex flex-1 items-center gap-2">
      {item.category === "skills" && item.data?.icon ? (
        <span className="shrink-0 text-ui-base" aria-hidden="true" data-testid="skill-picker-icon">
          {item.data.icon}
        </span>
      ) : (
        <MessagesSquare className="size-3.5 shrink-0 text-foreground" />
      )}
      {item.category === "skills" && item.data?.brandColor ? (
        <span
          className="size-2 shrink-0 rounded-full"
          style={{ backgroundColor: item.data.brandColor }}
          aria-hidden="true"
          data-testid="skill-picker-color"
        />
      ) : null}
      <span className="min-w-0 truncate text-ui-base font-medium text-foreground">
        {item.displayLabel ?? item.label}
      </span>
      <span className="min-w-0 truncate text-ui-xs text-foreground-subtlest">
        {item.description}
      </span>
    </span>
  );
}
