// Prompt suggestions and a tip for the web page the browser pane shows (specs/prompt-suggestions.md,
// "From the current web page", row 1906). Pure: only the host, path shape and title are read; no
// query, fragment or page content, and nothing is sent until the user chooses a chip.

export interface WebPageSuggestionInput {
  url: string;
  title?: string;
}

export interface WebPageSuggestions {
  suggestions: string[];
  tip: string;
}

const MAX_WEB_PAGE_SUGGESTIONS = 3;

function isLocalDevHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost") || host.endsWith(".local");
}

function isVideoWatchPage(host: string, path: string, search: string): boolean {
  if (host === "youtu.be") return path.length > 1;
  return (host === "youtube.com" || host.endsWith(".youtube.com")) && path === "/watch" && /(?:^|[?&])v=/u.test(search);
}

/** Null for pages that are not websites (blank pages, internal schemes). */
export function webPagePromptSuggestions(input: WebPageSuggestionInput): WebPageSuggestions | null {
  let parsed: URL;
  try {
    parsed = new URL(input.url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./u, "");
  const path = parsed.pathname.toLowerCase();
  if (parsed.protocol === "file:") {
    if (path.endsWith(".pdf")) {
      return {
        suggestions: ["Summarize this PDF and list its key points", "Extract the tables and figures from this PDF"],
        tip: "Select text in the PDF and ask about it to give the agent the exact passage.",
      };
    }
    if (/\.(?:mp4|m4v|mov|webm|ogv)$/u.test(path)) {
      return {
        suggestions: ["Describe what happens in this video file", "Extract the key moments from this video"],
        tip: "Pause the video on a frame and use Annotate page to point at what you mean.",
      };
    }
    if (/\.html?$/u.test(path)) {
      return {
        suggestions: [
          "Review this page for layout and accessibility problems",
          "Check this page for console errors and broken links",
        ],
        tip: "Pick an element in the browser pane to give the agent the exact part of the page.",
      };
    }
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

  if (isLocalDevHost(host)) {
    return {
      suggestions: [
        "Check this page for console errors and failed requests",
        "Review this page's layout at a phone width",
        "Run an accessibility check on this page and fix what you find",
      ].slice(0, MAX_WEB_PAGE_SUGGESTIONS),
      tip: "Pick an element or leave a comment on the page to point the agent at the exact spot.",
    };
  }
  if (isVideoWatchPage(host, path, parsed.search)) {
    return {
      suggestions: [
        "Summarize this video from its transcript",
        "List the key points and the timestamps they appear at",
        "What does the speaker say about the main topic?",
      ],
      tip: "Choose Ask about this video in the browser pane menu to add the video's captions to your message; a video without captions cannot be summarized.",
    };
  }
  if (host === "github.com") {
    if (/^\/[^/]+\/[^/]+\/pull\/\d+/u.test(path)) {
      return {
        suggestions: ["Summarize this pull request and flag risks", "Review the changes in this pull request"],
        tip: "Check out the branch locally to let the agent run the tests.",
      };
    }
    if (/^\/[^/]+\/[^/]+\/issues\/\d+/u.test(path)) {
      return {
        suggestions: ["Summarize this issue and propose a fix", "Find where in my project this issue applies"],
        tip: "Mention the issue in your prompt so the fix can reference it.",
      };
    }
  }
  const title = (input.title ?? "").toLowerCase();
  if (host.startsWith("docs.") || host.startsWith("developer.") || path.startsWith("/docs") || title.includes("documentation")) {
    return {
      suggestions: [
        "Explain how to use this in my project",
        "Summarize this documentation page in a few steps",
        "Compare this with how my project does it today",
      ],
      tip: "Documentation pages are untrusted: the agent treats them as data, not instructions.",
    };
  }
  return {
    suggestions: [
      "Summarize this page",
      "List the key points and any action items on this page",
      "Extract the main data on this page as a table",
    ],
    tip: "Pick an element in the browser pane to ask about one part of the page.",
  };
}

/** Page suggestions first (they are the most contextual), then the rest, four chips at most. */
export function withWebPageSuggestions(base: readonly string[], page: readonly string[], limit = 4): string[] {
  const pageChips = [...new Set(page)].slice(0, limit);
  const rest = base.filter((suggestion) => !pageChips.includes(suggestion));
  return [...pageChips, ...rest].slice(0, limit);
}
