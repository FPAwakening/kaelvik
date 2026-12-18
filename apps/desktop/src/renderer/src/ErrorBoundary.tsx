import { Component, type ErrorInfo, type ReactNode } from "react";
import { tNow } from "./i18n.js";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | undefined;
}

/**
 * The last line of defence for the window: a component that throws while
 * drawing would otherwise take the whole tree down and leave a blank page,
 * with nothing to say what happened or how to get back. The work itself is
 * not in the window — conversations run in the main process and are stored by
 * the security core — so drawing the interface again picks a running
 * conversation up where it is.
 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: undefined };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // Kept in the console for whoever looks into it; nothing is sent anywhere.
    console.error("The interface failed to draw:", error, info.componentStack);
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (error === undefined) return this.props.children;
    return (
      <div className="crash" role="alert">
        <h2>{tNow("crash.title")}</h2>
        <p>{tNow("crash.body")}</p>
        <button type="button" className="btn primary" onClick={() => window.location.reload()}>
          {tNow("crash.reload")}
        </button>
        <details>
          <summary>{tNow("crash.detail")}</summary>
          <pre>{`${error.name}: ${error.message}\n${error.stack ?? ""}`.slice(0, 4000)}</pre>
        </details>
      </div>
    );
  }
}
