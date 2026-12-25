// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `model.decide` and `model.classify` world reads (specs/typed-decisions.md, specs/content-policy-classification.md).
import {
  parseContentPolicy,
  validatePolicyContent,
  type ContentPolicy,
  type PolicyContent,
  type PolicyDecisionRecord,
} from "@orvlet/core";
import type { FileSystemPort } from "@orvlet/contracts";
import { WorkflowError } from "@orvlet/dynamic-workflow";
/** The runtime call behind `model.classify`; a failed classification resolves a `failed` record. */
export type WorkflowClassifyPort = (
  policy: ContentPolicy,
  content: PolicyContent,
) => Promise<PolicyDecisionRecord>;

/** The runtime call behind `model.decide`; a failed decision resolves `{ status: "failed" }`. */
export type WorkflowDecidePort = (request: {
  question: string;
  options: unknown;
  context?: string;
  images?: { mediaType: string; dataUrl: string }[];
}) => Promise<
  | { status: "decided"; choice: unknown; index: number }
  | { status: "failed"; code: string; message: string }
>;

export interface ModelReadDeps {
  readonly fileSystemPort: FileSystemPort;
  readonly cwd: string;
  readonly decide?: WorkflowDecidePort;
  readonly classify?: WorkflowClassifyPort;
  readonly assertWithinWorkspace: (op: string, cwd: string, arg: string) => string;
}

/**
 * `model.classify({ policy, text } | { policy, conversation })` (specs/content-policy-classification.md):
 * reads the policy file inside the workspace, validates it and the content, and asks the classify port.
 * Returns the decision record; a failed classification resolves a `failed` record (it does not reject),
 * so the script can count and review it.
 */
export async function worldClassify(deps: ModelReadDeps, args: unknown[]): Promise<PolicyDecisionRecord> {
  if (!deps.classify) throw new WorkflowError("DriverError", "model.classify is not available here.");
  const [request] = args;
  if (args.length !== 1 || typeof request !== "object" || request === null || Array.isArray(request)) {
    throw new WorkflowError("DriverError", "model.classify takes one object: { policy, text } or { policy, conversation }.");
  }
  const { policy: policyPath, text, conversation, images } = request as Record<string, unknown>;
  if (typeof policyPath !== "string") throw new WorkflowError("DriverError", "model.classify: policy must be a workspace-relative path.");
  if (images !== undefined) {
    if (conversation !== undefined) throw new WorkflowError("DriverError", "model.classify: images go with text, not a conversation.");
    if (!Array.isArray(images) || images.length === 0 || images.some((path) => typeof path !== "string"))
      throw new WorkflowError("DriverError", "model.classify: images must be a non-empty array of workspace-relative paths.");
  } else if ((text === undefined) === (conversation === undefined)) {
    throw new WorkflowError("DriverError", "model.classify: give exactly one of text, conversation or images.");
  }
  const classifyImages = images === undefined ? [] : await readWorkflowImages(deps, "model.classify", images as string[]);
  const absolute = deps.assertWithinWorkspace("model.classify", deps.cwd, policyPath);
  let policy: ContentPolicy;
  let content: PolicyContent;
  try {
    policy = parseContentPolicy((await deps.fileSystemPort.readTextFile({ path: absolute })).content);
    content =
      images !== undefined
        ? { kind: "image", images: classifyImages, ...(text === undefined ? {} : { text: String(text) }) }
        : text !== undefined
        ? { kind: "text", text: String(text) }
        : { kind: "conversation", turns: conversation as Extract<PolicyContent, { kind: "conversation" }>["turns"] };
    validatePolicyContent(content);
  } catch (error) {
    throw new WorkflowError("DriverError", `model.classify: ${error instanceof Error ? error.message : String(error)}`);
  }
  return await deps.classify(policy, content);
}

const DECIDE_IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const DECIDE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** Reads workspace-relative image files (PNG, JPEG, GIF, WebP; at most 5 MiB each) as data URLs. */
async function readWorkflowImages(deps: ModelReadDeps, op: string, paths: string[]): Promise<{ mediaType: string; dataUrl: string }[]> {
  const out: { mediaType: string; dataUrl: string }[] = [];
  for (const path of paths) {
    const absolute = deps.assertWithinWorkspace(op, deps.cwd, path);
    const extension = path.slice(path.lastIndexOf(".")).toLowerCase();
    const mediaType = DECIDE_IMAGE_TYPES[extension];
    if (!mediaType) throw new WorkflowError("DriverError", `${op}: ${path} is not a PNG, JPEG, GIF or WebP file.`);
    let bytes: Uint8Array;
    try {
      bytes = (await deps.fileSystemPort.readBinaryFile({ path: absolute, maxBytes: DECIDE_IMAGE_MAX_BYTES })).content;
    } catch (error) {
      throw new WorkflowError(
        "DriverError",
        `${op}: ${path} could not be read (${error instanceof Error ? error.message : String(error)}); images are at most 5 MiB.`,
      );
    }
    out.push({ mediaType, dataUrl: `data:${mediaType};base64,${Buffer.from(bytes).toString("base64")}` });
  }
  return out;
}

/**
 * `model.decide(request)` (specs/typed-decisions.md): validates the request shape, reads image
 * paths inside the workspace, and asks the decide port. A failed decision rejects with its message.
 */
export async function worldDecide(deps: ModelReadDeps, args: unknown[]): Promise<{ choice: unknown; index: number }> {
  if (!deps.decide) throw new WorkflowError("DriverError", "model.decide is not available here.");
  const [request] = args;
  if (args.length !== 1 || typeof request !== "object" || request === null || Array.isArray(request)) {
    throw new WorkflowError("DriverError", "model.decide takes one object: { question, options, context?, images? }.");
  }
  const { question, options, context, images } = request as Record<string, unknown>;
  if (typeof question !== "string") throw new WorkflowError("DriverError", "model.decide: question must be a string.");
  if (context !== undefined && typeof context !== "string")
    throw new WorkflowError("DriverError", "model.decide: context must be a string.");
  if (images !== undefined && (!Array.isArray(images) || images.some((path) => typeof path !== "string")))
    throw new WorkflowError("DriverError", "model.decide: images must be an array of workspace-relative paths.");
  const decisionImages = await readWorkflowImages(deps, "model.decide", (images as string[] | undefined) ?? []);
  const result = await deps.decide({
    question,
    options,
    ...(context === undefined ? {} : { context }),
    ...(decisionImages.length > 0 ? { images: decisionImages } : {}),
  });
  if (result.status !== "decided") throw new WorkflowError("DriverError", `model.decide failed: ${result.message}`);
  return { choice: result.choice, index: result.index };
}

