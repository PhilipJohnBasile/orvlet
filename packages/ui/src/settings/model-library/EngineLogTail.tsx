/**
 * Model library → Engine → Engine log (specs/orvlet-engine.md, "Engine page"): the log tail with a
 * level and text filter, Follow (the newest entry kept in view; scrolling up pauses it) and Request
 * stats (request entries as the same stats line as `orvlet engine logs --stats`).
 */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { FileTextIcon } from "lucide-react";
import type { OrvletEngineLogEntry } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { filterLogEntries, isScrolledToEnd, logLineText, type LogLevelFilter } from "./engineMonitorShared.js";

export function EngineLogTail({
  entries,
  logFile,
  follow,
  onFollowChange,
  onReveal,
}: {
  entries: readonly OrvletEngineLogEntry[];
  logFile: string | null | undefined;
  follow: boolean;
  onFollowChange: (follow: boolean) => void;
  onReveal: (path: string) => void;
}) {
  const [level, setLevel] = useState<LogLevelFilter>("all");
  const [text, setText] = useState("");
  const [stats, setStats] = useState(false);
  const logBox = useRef<HTMLDivElement | null>(null);
  const pinned = useRef(true);
  const logs = useMemo(() => filterLogEntries(entries, level, text), [entries, level, text]);

  useLayoutEffect(() => {
    const box = logBox.current;
    if (follow && box && pinned.current) box.scrollTop = box.scrollHeight;
  }, [follow, logs]);

  return (
    <SettingsGroupCard>
      <div className="space-y-2 px-4 py-3" data-testid="engine-monitor-log">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-ui-base font-medium text-foreground">Engine log</span>
          <Select value={level} onValueChange={(value) => setLevel(value as LogLevelFilter)}>
            <SelectTrigger aria-label="Log level" className="w-36" data-testid="engine-monitor-log-level">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All levels</SelectItem>
              <SelectItem value="warn">Warnings and errors</SelectItem>
              <SelectItem value="error">Errors</SelectItem>
            </SelectContent>
          </Select>
          <Input
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder="Filter the log"
            aria-label="Filter the log"
            className="max-w-xs"
            data-testid="engine-monitor-log-filter"
          />
          <label className="flex items-center gap-1.5 text-ui-sm text-foreground">
            <Checkbox
              checked={follow}
              onCheckedChange={(checked) => {
                pinned.current = true;
                onFollowChange(checked === true);
              }}
              data-testid="engine-monitor-log-follow"
            />
            Follow
          </label>
          <label className="flex items-center gap-1.5 text-ui-sm text-foreground">
            <Checkbox checked={stats} onCheckedChange={(checked) => setStats(checked === true)} data-testid="engine-monitor-log-stats" />
            Request stats
          </label>
          {logFile ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="ml-auto"
              data-testid="engine-monitor-reveal-log"
              onClick={() => onReveal(logFile)}
            >
              <FileTextIcon aria-hidden="true" />
              Reveal log file
            </Button>
          ) : null}
        </div>
        <p className="text-ui-xs text-foreground-subtle">
          Metadata only: the log never holds prompts, responses or keys.{" "}
          {logs.length === entries.length ? `${logs.length} entries` : `${logs.length} of ${entries.length} entries`}
          {follow ? ", following new entries" : ""}.
        </p>
        {/* A region, not a live log: it refreshes every 2 s and would talk over the user. */}
        <div
          ref={logBox}
          className="max-h-72 overflow-auto rounded-md bg-surface px-3 py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
          tabIndex={0}
          role="region"
          aria-label="Engine log entries"
          data-testid="engine-monitor-log-box"
          onScroll={(event) => {
            pinned.current = isScrolledToEnd(event.currentTarget);
          }}
        >
          {logs.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">No log entries match.</p>
          ) : (
            <ol className="space-y-0.5 font-mono text-ui-sm">
              {logs.map((entry, index) => (
                <li
                  key={`${entry.time}-${index}`}
                  className={entry.level === "error" ? "text-destructive" : entry.level === "warn" ? "text-warning" : "text-foreground"}
                  data-testid="engine-monitor-log-entry"
                >
                  {logLineText(entry, stats)}
                </li>
              ))}
            </ol>
          )}
        </div>
      </div>
    </SettingsGroupCard>
  );
}
