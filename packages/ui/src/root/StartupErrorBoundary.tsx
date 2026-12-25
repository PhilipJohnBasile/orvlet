import { Component, type ErrorInfo, type ReactNode } from "react";
import { formatStartupMessage } from "@/root/startupMessages.js";

interface StartupErrorBoundaryProps {
  children: ReactNode;
}

interface StartupErrorBoundaryState {
  error: Error | null;
}

function normalizeError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(typeof error === "string" ? error : formatStartupMessage("appError.unknown"));
}

/**
 * Lightweight frame-1 error boundary for the split startup entry (@orvlet/ui/startup-shell).
 * Avoids pulling the full i18n catalog or icon packs into the initial renderer chunk while still
 * offering Reload / Retry if StartupShell or the lazy root loader fails.
 */
export class StartupErrorBoundary extends Component<
  StartupErrorBoundaryProps,
  StartupErrorBoundaryState
> {
  state: StartupErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): StartupErrorBoundaryState {
    return { error: normalizeError(error) };
  }

  override componentDidCatch(error: unknown, errorInfo: ErrorInfo) {
    console.error("[StartupErrorBoundary] Startup subtree crashed:", error, errorInfo.componentStack);
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  private handleReload = () => {
    if (typeof window !== "undefined") {
      window.location.reload();
    }
  };

  override render() {
    if (!this.state.error) return this.props.children;
    const summary = this.state.error.message.trim() || formatStartupMessage("appError.unknown");
    return (
      <div className="flex h-dvh w-full items-center justify-center bg-background p-6 text-foreground">
        <div
          role="alert"
          className="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-md"
        >
          <h1 className="text-ui-lg font-medium text-foreground">
            {formatStartupMessage("appError.title")}
          </h1>
          <p className="mt-2 text-ui-base text-foreground-subtle">
            {formatStartupMessage("appError.description")}
          </p>
          <div className="mt-4 rounded-lg border border-border bg-background px-3 py-2 font-mono text-ui-sm text-foreground-subtle">
            {summary}
          </div>
          <div className="mt-5 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={this.handleReload}
              className="inline-flex h-7 items-center justify-center rounded-lg bg-primary px-3 text-ui-base font-medium text-primary-foreground hover:bg-primary/85"
            >
              {formatStartupMessage("appError.reload")}
            </button>
            <button
              type="button"
              onClick={this.handleReset}
              className="inline-flex h-7 items-center justify-center rounded-lg border border-border bg-card px-3 text-ui-base font-medium text-foreground hover:bg-hover"
            >
              {formatStartupMessage("appError.retry")}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
