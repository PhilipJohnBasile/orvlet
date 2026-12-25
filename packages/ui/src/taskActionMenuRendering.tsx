import type { LucideIcon } from "lucide-react";
import type { TaskActionMenuContentProps } from "./taskActionMenuTypes.js";

/** Disabled rows ignore the pointer, so their wrapper also exposes the reason. */
function withDisabledReason(node: React.ReactNode, disabled: boolean, reason?: string) {
  return disabled && reason ? <div title={reason}>{node}</div> : node;
}

/** Shared presentation and disabled admission for dropdown and context-menu hosts. */
export function createTaskMenuRenderer({
  Item,
  SubMenu,
}: Pick<TaskActionMenuContentProps, "Item" | "SubMenu">) {
  function action(
    label: string,
    onSelect: () => void,
    options: {
      icon?: LucideIcon;
      disabled?: boolean;
      reason?: string;
      testId?: string;
      destructive?: boolean;
    } = {},
  ) {
    const { icon: Icon, disabled = false, reason, testId, destructive } = options;
    return withDisabledReason(
      <Item
        data-testid={testId}
        disabled={disabled}
        title={disabled ? reason : undefined}
        variant={destructive ? "destructive" : "default"}
        onSelect={() => {
          if (!disabled) onSelect();
        }}
      >
        {Icon ? <Icon aria-hidden="true" className="size-4 shrink-0" /> : null}
        {label}
      </Item>,
      disabled,
      reason,
    );
  }

  function submenu(label: string, Icon: LucideIcon, children: React.ReactNode) {
    return SubMenu ? (
      <SubMenu.Root>
        <SubMenu.Trigger>
          <Icon aria-hidden="true" className="size-4 shrink-0" />
          {label}
        </SubMenu.Trigger>
        <SubMenu.Content className="w-56 max-h-[min(var(--radix-dropdown-menu-content-available-height,100dvh),var(--radix-context-menu-content-available-height,100dvh))] max-w-[min(var(--radix-dropdown-menu-content-available-width,100dvw),var(--radix-context-menu-content-available-width,100dvw))] overflow-y-auto">
          {children}
        </SubMenu.Content>
      </SubMenu.Root>
    ) : (
      <>{children}</>
    );
  }

  return { action, submenu };
}
