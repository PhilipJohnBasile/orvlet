/** "Show more" under a task list: a real button, so it is reachable and operable by keyboard. */
export function TaskListShowMore({ label, onShowMore }: { label: string; onShowMore: () => void }) {
  return (
    <div className="pl-8.5">
      <button
        type="button"
        className="cursor-pointer rounded-sm text-ui-base text-foreground-subtlest hover:text-foreground-subtle focus-visible:ring-2 focus-visible:ring-ring"
        data-task-list-show-more="true"
        onClick={onShowMore}
      >
        {label}
      </button>
    </div>
  );
}
