import { Alert, Button } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiFailure } from "./api.js";
import { t } from "./i18n.js";

interface ReadState<T> {
  data?: T;
  error?: Error;
  pending: boolean;
  failures: number;
  updatedAt?: number;
}

export function retryDelay(error: Error, failures: number): number | undefined {
  if (error instanceof ApiFailure && error.status < 500) return undefined;
  return failures <= 3 ? 3000 * 2 ** (failures - 1) : undefined;
}

export function useRead<T>(
  load: ((signal: AbortSignal) => Promise<T>) | undefined,
  poll?: (data: T) => number | undefined,
) {
  const [state, setState] = useState<ReadState<T>>({ pending: true, failures: 0 });
  const request = useRef<AbortController | null>(null);

  const refresh = useCallback(() => {
    if (load === undefined) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    setState((prev) => ({ ...prev, pending: true }));
    load(signal).then(
      (data) => {
        if (!controller.signal.aborted)
          setState({ data, pending: false, failures: 0, updatedAt: Date.now() });
      },
      (error: Error) => {
        if (controller.signal.aborted) return;
        setState((prev) => ({
          ...(error instanceof ApiFailure && (error.status === 401 || error.status === 403)
            ? {}
            : prev),
          error,
          pending: false,
          failures: prev.failures + 1,
        }));
      },
    );
  }, [load]);

  useEffect(() => {
    refresh();
    return () => request.current?.abort();
  }, [refresh]);

  useEffect(() => {
    if (load === undefined || state.pending) return;
    const delay = state.error
      ? retryDelay(state.error, state.failures)
      : state.data !== undefined
        ? poll?.(state.data)
        : undefined;
    if (delay === undefined) return;

    const resume = () => {
      if (!document.hidden) refresh();
    };
    const timer = setTimeout(resume, delay);
    document.addEventListener("visibilitychange", resume);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [load, state, poll, refresh]);

  return { ...state, refresh };
}

export function ReadError({
  read,
}: {
  read: { error?: Error; pending: boolean; refresh: () => void };
}) {
  if (!read.error) return null;
  return (
    <Alert
      type="error"
      showIcon
      title={t("admin.api.loadFailed")}
      description={read.error.message}
      action={
        <Button size="small" onClick={read.refresh} loading={read.pending}>
          {t("admin.rv.retry")}
        </Button>
      }
    />
  );
}
