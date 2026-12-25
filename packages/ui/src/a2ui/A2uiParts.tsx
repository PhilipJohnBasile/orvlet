// Parts of the A2UI surface renderer (specs/a2ui-surfaces.md): the scope, icon and layout mappings,
// placeholders, check messages and the Button whose event action only prepares an editable draft.
import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BellIcon,
  CalendarIcon,
  CameraIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleHelpIcon,
  CircleUserIcon,
  DownloadIcon,
  EyeIcon,
  FolderIcon,
  HeartIcon,
  HomeIcon,
  InfoIcon,
  LockIcon,
  MailIcon,
  MapPinIcon,
  MenuIcon,
  PauseIcon,
  PencilIcon,
  PhoneIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SendIcon,
  SettingsIcon,
  ShareIcon,
  ShoppingCartIcon,
  StarIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UploadIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import {
  a2uiActionDraft,
  a2uiActionId,
  a2uiActionCallId,
  failingA2uiChecks,
  parseA2uiPointer,
  planA2uiAction,
  type A2uiEvalContext,
  type A2uiJson,
  type A2uiSurface,
} from "@orvlet/shared/a2ui";
import { Button } from "@/components/ui/button.js";
import { logger } from "@/logger.js";
import {
  ANSWER_FOLLOW_UP_MESSAGES,
  AnswerFollowUpTargetContext,
  type AnswerFollowUpOutcome,
} from "@/visualization/InteractiveAnswerFollowUp.js";

/** Where a surface's actions may prepare a draft: the owning conversation's assistant scope. */
export interface A2uiSurfaceScope {
  /** `workspaceIdentity?.trim() || workspacePath`. */
  workspaceKey: string;
  sessionId: string;
  /** The assistant row or MCP tool call the surface came from. */
  responseKey: string;
  /** The project folder, for project media; absent when the owner has none. */
  workspacePath?: string;
}

export const ICONS: Record<string, LucideIcon> = {
  accountCircle: CircleUserIcon,
  add: PlusIcon,
  arrowBack: ArrowLeftIcon,
  arrowForward: ArrowRightIcon,
  calendarToday: CalendarIcon,
  call: PhoneIcon,
  camera: CameraIcon,
  check: CheckIcon,
  close: XIcon,
  delete: Trash2Icon,
  download: DownloadIcon,
  edit: PencilIcon,
  event: CalendarIcon,
  error: CircleAlertIcon,
  favorite: HeartIcon,
  folder: FolderIcon,
  help: CircleHelpIcon,
  home: HomeIcon,
  info: InfoIcon,
  locationOn: MapPinIcon,
  lock: LockIcon,
  mail: MailIcon,
  menu: MenuIcon,
  notifications: BellIcon,
  pause: PauseIcon,
  person: CircleUserIcon,
  phone: PhoneIcon,
  play: PlayIcon,
  refresh: RefreshCwIcon,
  search: SearchIcon,
  send: SendIcon,
  settings: SettingsIcon,
  share: ShareIcon,
  shoppingCart: ShoppingCartIcon,
  star: StarIcon,
  upload: UploadIcon,
  visibility: EyeIcon,
  warning: TriangleAlertIcon,
};

export const TEXT_VARIANTS: Record<string, string> = {
  h1: "text-ui-xl font-semibold",
  h2: "text-ui-lg font-semibold",
  h3: "text-ui-base font-semibold",
  h4: "text-ui-base font-semibold",
  h5: "text-ui-base font-medium",
  caption: "text-ui-sm text-foreground-subtle",
  body: "text-ui-base",
};
export const JUSTIFY: Record<string, string> = {
  start: "justify-start",
  center: "justify-center",
  end: "justify-end",
  spaceBetween: "justify-between",
  spaceAround: "justify-around",
  spaceEvenly: "justify-evenly",
  stretch: "justify-stretch",
};
export const ALIGN: Record<string, string> = { start: "items-start", center: "items-center", end: "items-end", stretch: "items-stretch" };

/** The MCP server that produced a surface and the one way its controls may call that server's tools. */
export interface A2uiMcpBinding {
  serverName: string;
  /** Sends one tools/call through the task's MCP path (approvals apply); rejects when it is not run. */
  call(tool: string, args: Record<string, unknown>): Promise<{ content?: ReadonlyArray<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }>;
}

export interface SurfaceRuntime {
  mcp: A2uiMcpBinding | null;
  surface: A2uiSurface;
  model: A2uiJson | undefined;
  setValue(pointer: string, value: A2uiJson): void;
  ui: Record<string, string>;
  setUi(key: string, value: string): void;
  sourceLabel: string;
  scope: A2uiSurfaceScope | null;
}

/** One pressed action, with the IDs a response is correlated by (row 2514). */
export interface A2uiActionResponseRequest {
  actionId: string;
  callId: string;
  name: string;
  surfaceId: string;
  componentId: string;
  context: ReadonlyArray<{ key: string; value: string }>;
}

/**
 * Offered where a pressed action must return a response to the running agent as a tool result
 * (an AskUserQuestion card carrying a surface). Without it, an action prepares an editable draft.
 */
export interface A2uiActionResponder {
  respond(request: A2uiActionResponseRequest): Promise<void>;
}

export const A2uiActionResponderContext = createContext<A2uiActionResponder | null>(null);

export const prop = (props: Record<string, unknown>, key: string): unknown => (Object.hasOwn(props, key) ? props[key] : undefined);

export function Placeholder({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-md border border-dashed border-border px-2 py-1 text-ui-sm text-foreground-subtle" data-a2ui-placeholder="">
      {children}
    </div>
  );
}

export function ChecksList({ messages }: { messages: string[] }) {
  if (!messages.length) return null;
  return (
    <ul className="text-ui-sm text-destructive" data-a2ui-checks="">
      {messages.map((message, index) => (
        <li key={index}>{message}</li>
      ))}
    </ul>
  );
}

export function A2uiButton({ id, props, context, runtime, children }: { id: string; props: Record<string, unknown>; context: A2uiEvalContext; runtime: SurfaceRuntime; children: ReactNode }) {
  const target = useContext(AnswerFollowUpTargetContext);
  const responder = useContext(A2uiActionResponderContext);
  const [status, setStatus] = useState<AnswerFollowUpOutcome | "local" | "sent" | null>(null);
  const [pending, setPending] = useState(false);
  const pressCount = useRef(0);
  const failing = failingA2uiChecks(prop(props, "checks"), context);
  const plan = planA2uiAction(prop(props, "action"), context);
  const variant = prop(props, "variant") === "primary" ? "default" : prop(props, "variant") === "borderless" ? "ghost" : "outline";
  const canRespond = plan.kind === "event" && responder !== null;
  const canDraft = plan.kind === "event" && Boolean(target && runtime.scope);
  const unavailable =
    plan.kind === "unavailable"
      ? plan.reason
      : plan.kind === "event" && !canDraft && !canRespond
        ? "Actions open a draft only inside the conversation."
        : null;
  const press = async () => {
    if (plan.kind === "local") {
      setStatus("local");
      return;
    }
    if (plan.kind !== "event" || (!canRespond && (!target || !runtime.scope))) return;
    const actionId = a2uiActionId(runtime.surface.surfaceId, id, plan.name);
    pressCount.current += 1;
    const callId = a2uiActionCallId(actionId, pressCount.current);
    setPending(true);
    if (responder) {
      try {
        await responder.respond({
          actionId,
          callId,
          name: plan.name,
          surfaceId: runtime.surface.surfaceId,
          componentId: id,
          context: plan.context,
        });
        setStatus("sent");
      } catch (error) {
        logger.warn("[a2ui] returning an action response failed", { error: String(error) });
        setStatus("unavailable");
      }
      setPending(false);
      return;
    }
    const text = a2uiActionDraft({
      name: plan.name,
      surfaceId: runtime.surface.surfaceId,
      componentId: id,
      source: runtime.sourceLabel,
      context: plan.context,
      actionId,
      callId,
    });
    let outcome: AnswerFollowUpOutcome;
    try {
      outcome = await target!.prepare({
        workspaceKey: runtime.scope!.workspaceKey,
        sessionId: runtime.scope!.sessionId,
        responseKey: runtime.scope!.responseKey,
        componentId: `a2ui:${runtime.surface.surfaceId}:${id}`,
        text,
      });
    } catch (error) {
      logger.warn("[a2ui] preparing an action draft failed", { error: String(error) });
      outcome = "unavailable";
    }
    setPending(false);
    setStatus(outcome);
  };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Button
        type="button"
        size="sm"
        variant={variant}
        disabled={failing.length > 0 || pending || Boolean(unavailable)}
        aria-busy={pending}
        title={unavailable ?? undefined}
        data-a2ui-action-id={plan.kind === "event" ? a2uiActionId(runtime.surface.surfaceId, id, plan.name) : undefined}
        data-a2ui-action={plan.kind === "event" ? plan.name : plan.kind}
        onClick={() => void press()}
        className="h-auto min-h-7 whitespace-normal"
      >
        {children}
      </Button>
      <ChecksList messages={failing} />
      {unavailable ? <span className="text-ui-xs text-foreground-subtle">{unavailable}</span> : null}
      <span role="status" className="text-ui-xs text-foreground-subtle" data-a2ui-action-status={status ?? ""}>
        {status === "local"
          ? "Done locally"
          : status === "sent"
            ? "Action response sent to the agent."
            : status
              ? ANSWER_FOLLOW_UP_MESSAGES[status]
              : ""}
      </span>
    </div>
  );
}

/** Local edits stored as pointer → JSON text in the interaction owner; undecodable ones are dropped. */
export function decodeEdits(values: Record<string, string | number | boolean> | undefined): Record<string, A2uiJson> {
  const edits: Record<string, A2uiJson> = {};
  for (const [pointer, encoded] of Object.entries(values ?? {})) {
    if (typeof encoded !== "string" || !parseA2uiPointer(pointer)) continue;
    try {
      edits[pointer] = JSON.parse(encoded) as A2uiJson;
    } catch {
      // A stored value that no longer decodes falls back to the agent's value.
    }
  }
  return edits;
}
