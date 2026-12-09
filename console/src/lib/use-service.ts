import { useCallback, useEffect, useRef, useState } from "react";

import { getToken, subscribeToken } from "./api";
import { errorText, isUnauthorized } from "./service";

export type Loadable<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; data: T }
  | { status: "error"; message: string; unauthorized: boolean };

/**
 * Runs a reader and re-runs it when the admin token changes.
 *
 * A missing token is not an error state: it is the normal first visit, so the
 * UI can ask for the token instead of rendering a failure banner.
 */
export function useService<T>(reader: () => Promise<T>, deps: unknown[] = [], options: { pollMs?: number } = {}) {
  const [state, setState] = useState<Loadable<T>>({ status: "idle" });
  const [token, setTokenState] = useState(() => getToken());
  const readerRef = useRef(reader);
  readerRef.current = reader;
  const alive = useRef(true);

  useEffect(() => {
    const unsubscribe = subscribeToken(setTokenState);
    return () => {
      unsubscribe();
    };
  }, []);

  const reload = useCallback(async () => {
    if (!getToken()) {
      setState({ status: "idle" });
      return;
    }
    setState((previous) => (previous.status === "ready" ? previous : { status: "loading" }));
    try {
      const data = await readerRef.current();
      if (alive.current) setState({ status: "ready", data });
    } catch (error) {
      if (alive.current) {
        setState({ status: "error", message: errorText(error), unauthorized: isUnauthorized(error) });
      }
    }
    // deps drive re-reads; readerRef keeps the latest closure without re-firing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, ...deps]);
  useEffect(() => {
    alive.current = true;
    void reload();
    return () => {
      alive.current = false;
    };
  }, [reload]);

  useEffect(() => {
    if (!options.pollMs) return;
    if (!token) return;
    const timer = window.setInterval(() => void reload(), options.pollMs);
    return () => window.clearInterval(timer);
  }, [reload, options.pollMs, token]);

  return { ...state, reload };
}

export function useNow(intervalMs = 5000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}
