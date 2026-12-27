import { useCallback, useEffect, useRef, useState } from "react";

export type QueryResult<T> =
  | { readonly status: "loading"; readonly data: T | null; readonly error: null }
  | { readonly status: "success"; readonly data: T; readonly error: null }
  | { readonly status: "error"; readonly data: T | null; readonly error: string };

export interface PollingResult<T> {
  readonly state: QueryResult<T>;
  readonly reload: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

export function usePolling<T>(load: () => Promise<T>, intervalMs: number): PollingResult<T> {
  const [state, setState] = useState<QueryResult<T>>({ status: "loading", data: null, error: null });
  const generation = useRef(0);
  const inFlight = useRef(false);
  const rerunRequested = useRef(false);

  const consumeRerunRequest = useCallback(() => {
    const rerun = rerunRequested.current;
    rerunRequested.current = false;
    return rerun;
  }, []);

  const execute = useCallback(async () => {
    if (inFlight.current) {
      rerunRequested.current = true;
      return;
    }
    inFlight.current = true;
    try {
      do {
        const expectedGeneration = generation.current;
        try {
          const data = await load();
          if (generation.current === expectedGeneration) {
            setState({ status: "success", data, error: null });
          }
        } catch (error) {
          if (generation.current === expectedGeneration) {
            setState((previous) => ({ status: "error", data: previous.data, error: errorMessage(error) }));
          }
        }
      } while (consumeRerunRequest());
    } finally {
      inFlight.current = false;
    }
  }, [consumeRerunRequest, load]);

  useEffect(() => {
    generation.current += 1;
    void execute();
    const interval = window.setInterval(() => {
      void execute();
    }, intervalMs);
    return () => {
      generation.current += 1;
      inFlight.current = false;
      rerunRequested.current = false;
      window.clearInterval(interval);
    };
  }, [execute, intervalMs]);

  const reload = useCallback(() => {
    void execute();
  }, [execute]);

  return { state, reload };
}
