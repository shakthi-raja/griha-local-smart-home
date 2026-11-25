"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Fetched, Source } from "./api";

export interface ApiDataState<T> {
  data: T | undefined;
  source: Source | undefined;
  loading: boolean;
  error: boolean;
}

export interface UseApiDataOptions {
  /** Poll interval in ms. Omit for a one-shot load. */
  refreshMs?: number;
  /** Skip loading until true (e.g. waiting on a user action). */
  enabled?: boolean;
}

export interface ApiDataResult<T> extends ApiDataState<T> {
  refresh: () => void;
  setData: (updater: T | ((previous: T | undefined) => T | undefined)) => void;
}

/**
 * Small data-loading hook: keeps the last value while refreshing, avoids
 * overlapping requests, and polls on an interval when asked. Initial render
 * (including SSR) is always `loading: true`, so client-side mock data never
 * causes a hydration mismatch.
 */
export function useApiData<T>(
  key: string,
  loader: () => Promise<Fetched<T>>,
  options: UseApiDataOptions = {},
): ApiDataResult<T> {
  const { refreshMs, enabled = true } = options;
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  const [state, setState] = useState<ApiDataState<T>>({
    data: undefined,
    source: undefined,
    loading: true,
    error: false,
  });
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let busy = false;

    async function load(isRefresh: boolean): Promise<void> {
      if (busy) return;
      busy = true;
      if (!isRefresh) {
        setState((previous) => ({ ...previous, loading: true, error: false }));
      }
      try {
        const result = await loaderRef.current();
        if (cancelled) return;
        setState({ data: result.data, source: result.source, loading: false, error: false });
      } catch {
        if (cancelled) return;
        setState((previous) => ({ ...previous, loading: false, error: true }));
      } finally {
        busy = false;
      }
    }

    void load(false);
    const timer = refreshMs && refreshMs > 0 ? window.setInterval(() => void load(true), refreshMs) : undefined;
    return () => {
      cancelled = true;
      if (timer) window.clearInterval(timer);
    };
  }, [key, refreshMs, enabled, nonce]);

  const refresh = useCallback(() => setNonce((value) => value + 1), []);

  const setData = useCallback(
    (updater: T | ((previous: T | undefined) => T | undefined)) => {
      setState((previous) => ({
        ...previous,
        data: typeof updater === "function" ? (updater as (value: T | undefined) => T | undefined)(previous.data) : updater,
      }));
    },
    [],
  );

  return { ...state, refresh, setData };
}

/** Re-render on an interval — used for clock labels and relative times. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** True after mount; gates values that differ between server and client. */
export function useMounted(): boolean {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted;
}
