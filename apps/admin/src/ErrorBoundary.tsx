import { Button, Result } from "antd";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { t } from "./i18n.js";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | undefined;
}

/**
 * The last line of defence for the console: a component that throws while
 * drawing would otherwise take the whole tree down and leave a blank page.
 * Everything it shows lives on the server, so drawing again loses nothing.
 * The text comes from the flat message tables through `t` — a plain lookup
 * that does not depend on whatever part of the tree failed.
 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: undefined };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // Kept in the console for whoever looks into it; nothing is sent anywhere.
    console.error("The console failed to draw:", error, info.componentStack);
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (error === undefined) return this.props.children;
    return (
      <Result
        status="error"
        title={t("crash.title")}
        subTitle={
          <>
            {t("crash.bodyServer")}
            <br />
            <code style={{ fontSize: 12 }}>{`${error.name}: ${error.message}`.slice(0, 300)}</code>
          </>
        }
        extra={
          <Button type="primary" onClick={() => window.location.reload()}>
            {t("crash.reload")}
          </Button>
        }
      />
    );
  }
}
