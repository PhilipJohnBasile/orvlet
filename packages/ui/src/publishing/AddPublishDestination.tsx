// Add destination… of the Publish dialog (specs/publishing.md, "Destinations").
import { FolderIcon, LinkIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type { IPlatformService } from "@orvlet/shared";
import type { PublishDestination } from "@orvlet/shared/publishing";
import type { IPublishingService, SuggestedPublishFolder } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export function AddDestination(props: { service: IPublishingService; platform: Pick<IPlatformService, "selectDirectory">; onAdded: (destination: PublishDestination) => void }) {
  const { service, platform, onAdded } = props;
  const [suggested, setSuggested] = useState<SuggestedPublishFolder[]>([]);
  const [folder, setFolder] = useState<string | null>(null);
  const [baseUrl, setBaseUrl] = useState("");
  const [host, setHost] = useState("github.com");
  useEffect(() => {
    void service.suggestFolders().then(setSuggested).catch(() => setSuggested([]));
  }, [service]);
  const add = async (input: Parameters<IPublishingService["addDestination"]>[0]) => {
    try {
      onAdded(await service.addDestination(input));
    } catch (reason) {
      toast(errorText(reason), { variant: "warning" });
    }
  };
  return (
    <div className="flex flex-col gap-2 rounded-md border border-border p-2" data-testid="publish-add-destination">
      <div className="flex flex-wrap items-center gap-2">
        <LinkIcon aria-hidden="true" className="size-4 text-foreground-subtle" />
        <span className="text-ui-sm text-foreground">Secret gist on</span>
        <Input aria-label="GitHub host" className="h-7 w-44" value={host} onChange={(event) => setHost(event.target.value)} />
        <Button size="xs" variant="outline" data-testid="publish-add-gist" onClick={() => void add({ kind: "gist", host })}>
          Add
        </Button>
      </div>
      <p className="text-ui-xs text-foreground-subtlest">
        Uses GitHub CLI or the token saved in Settings → Git for that host. Gists are secret (unlisted).
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <FolderIcon aria-hidden="true" className="size-4 text-foreground-subtle" />
        <Button
          size="xs"
          variant="outline"
          onClick={() => void platform.selectDirectory().then((path) => path && setFolder(path))}
        >
          Choose folder…
        </Button>
        <span className="min-w-0 truncate text-ui-xs text-foreground-subtle">{folder ?? "No folder chosen"}</span>
      </div>
      {folder ? (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-label="Base URL (optional)"
            placeholder="Base URL, e.g. https://me.github.io/site (optional)"
            className="h-7 min-w-64 flex-1"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
          />
          <Button size="xs" variant="outline" onClick={() => void add({ kind: "folder", path: folder, baseUrl })}>
            Add folder
          </Button>
        </div>
      ) : null}
      {suggested.map((item) => (
        <div key={item.path} className="flex items-center gap-2">
          <FolderIcon aria-hidden="true" className="size-4 text-foreground-subtle" />
          <span className="min-w-0 flex-1 truncate text-ui-sm">{item.name}</span>
          <Button size="xs" variant="outline" onClick={() => void add({ kind: "folder", path: item.path, name: item.name })}>
            Add
          </Button>
        </div>
      ))}
      <p className="text-ui-xs text-foreground-subtlest">
        Orvlet writes files into a folder and nothing else: it does not commit, push or sync. Drive for desktop
        uploads what lands in its folder.
      </p>
    </div>
  );
}

