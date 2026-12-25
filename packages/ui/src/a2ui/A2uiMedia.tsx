// Image, Video and AudioPlayer of an A2UI surface (specs/a2ui-surfaces.md, "Media and consented
// remote images"). A remote image loads only for a host the user allowed in this workspace; video and
// audio play `data:` media or a project file read through the file service. Nothing here fetches.
import { useEffect, useState } from "react";
import { classifyA2uiImageUrl, classifyA2uiMediaUrl, type A2uiImageSource } from "@orvlet/shared/a2ui";
import { Button } from "@/components/ui/button.js";
import { useRestrictedProfile } from "@/hooks/useRestrictedProfile.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { isAbsoluteFilePath, joinFilePath } from "@/lib/path.js";
import { logger } from "@/logger.js";
import { useA2uiImageHosts } from "./a2uiMediaConsent.js";
import { Placeholder, type SurfaceRuntime } from "./A2uiParts.js";

const IMAGE_CLASS = "max-h-64 max-w-full rounded-md object-contain";

function RemoteImage({ source, description, runtime }: { source: Extract<A2uiImageSource, { kind: "remote" }>; description: string; runtime: SurfaceRuntime }) {
  const workspaceKey = runtime.scope?.workspaceKey ?? null;
  const { hosts, allow, revoke } = useA2uiImageHosts(workspaceKey);
  const { embedDecision } = useRestrictedProfile();
  const [failed, setFailed] = useState<string | null>(null);
  const lead = description ? `${description} · ` : "";
  if (!embedDecision(source.url).allowed)
    return (
      <Placeholder>
        {lead}Remote image not loaded ({source.host}) · blocked by the restricted profile
      </Placeholder>
    );
  if (!hosts.includes(source.host))
    return (
      <Placeholder>
        <span>
          {lead}Remote image not loaded ({source.host})
        </span>
        {workspaceKey ? (
          <span className="mt-1 flex flex-col items-start gap-1">
            <Button type="button" size="xs" variant="outline" onClick={() => allow(source.host)}>
              Allow images from {source.host} in this workspace
            </Button>
            <span className="text-ui-xs">Any image address on this host that an agent chooses will be requested and can carry data from the conversation.</span>
          </span>
        ) : (
          <span className="block text-ui-xs">Open this in its conversation to allow images from this host.</span>
        )}
      </Placeholder>
    );
  if (failed === source.url)
    return (
      <Placeholder>
        <span>
          {lead}Image unavailable ({source.host})
        </span>
        <Button type="button" size="xs" variant="ghost" className="ml-2" onClick={() => revoke(source.host)}>
          Stop allowing {source.host}
        </Button>
      </Placeholder>
    );
  return (
    <figure className="flex min-w-0 flex-col gap-1">
      <img src={source.url} alt={description} referrerPolicy="no-referrer" loading="lazy" decoding="async" className={IMAGE_CLASS} onError={() => setFailed(source.url)} />
      <figcaption className="flex flex-wrap items-center gap-2 text-ui-xs text-foreground-subtle">
        <span>{source.host}</span>
        <Button type="button" size="xs" variant="ghost" onClick={() => revoke(source.host)}>
          Stop allowing {source.host}
        </Button>
      </figcaption>
    </figure>
  );
}

export function A2uiImage({ url, description, runtime }: { url: string; description: string; runtime: SurfaceRuntime }) {
  const source = classifyA2uiImageUrl(url);
  if (source.kind === "data") return <img src={source.url} alt={description} className={IMAGE_CLASS} />;
  if (source.kind === "remote") return <RemoteImage source={source} description={description} runtime={runtime} />;
  return (
    <Placeholder>
      {description ? `${description} · ` : ""}Remote image not loaded{source.host ? ` (${source.host})` : ""} · {source.reason}
    </Placeholder>
  );
}

function ProjectMedia({ kind, path, label, runtime }: { kind: "video" | "audio"; path: string; label: string; runtime: SurfaceRuntime }) {
  const services = useOptionalServices();
  const root = runtime.scope?.workspacePath;
  const [state, setState] = useState<{ url: string } | { error: string } | null>(null);
  useEffect(() => {
    setState(null);
    if (!services || !root) return;
    let disposed = false;
    const full = isAbsoluteFilePath(path) ? path : joinFilePath(root, path);
    services.fileService
      .readMediaPreview({ path: full, withinRoot: root })
      .then((preview) => !disposed && setState({ url: `data:${preview.mediaType};base64,${preview.dataBase64}` }))
      .catch((error: unknown) => {
        logger.warn("[a2ui] project media was not read", { error: error instanceof Error ? error.message : String(error) });
        if (!disposed) setState({ error: "This file is not in the project, is too large or cannot be read." });
      });
    return () => {
      disposed = true;
    };
  }, [services, root, path]);
  if (!services || !root) return <Placeholder>Project media needs the project folder of this conversation.</Placeholder>;
  if (!state) return <Placeholder>Loading {kind}…</Placeholder>;
  if ("error" in state) return <Placeholder>{state.error}</Placeholder>;
  return <Player kind={kind} src={state.url} label={label} />;
}

function Player({ kind, src, label }: { kind: "video" | "audio"; src: string; label: string }) {
  return kind === "video" ? (
    <video controls playsInline preload="metadata" src={src} aria-label={label || undefined} className="max-h-64 max-w-full rounded-md" />
  ) : (
    <audio controls preload="metadata" src={src} aria-label={label || undefined} className="w-full max-w-md" />
  );
}

export function A2uiMedia({ kind, name, url, label, runtime }: { kind: "video" | "audio"; name: string; url: string; label: string; runtime: SurfaceRuntime }) {
  const source = classifyA2uiMediaUrl(url, kind);
  if (source.kind === "data") return <Player kind={kind} src={source.url} label={label} />;
  if (source.kind === "project") return <ProjectMedia kind={kind} path={source.path} label={label} runtime={runtime} />;
  return (
    <Placeholder>
      {name} is not shown in Orvlet ({source.reason})
    </Placeholder>
  );
}
