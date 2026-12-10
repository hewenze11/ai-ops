import { useSyncExternalStore } from "react";

import { getToken, subscribeToken } from "./api";

/**
 * The admin token as React state, without breaking hydration.
 *
 * The console ships a prerendered shell. That shell has no storage, so it can
 * only render the "not connected" state. If the first client render read
 * sessionStorage directly, a returning user would render "connected" where the
 * HTML says "not connected" -- React reports a hydration mismatch (minified
 * error #418) and throws the whole subtree away.
 *
 * `useSyncExternalStore` is the supported fix: during hydration React uses
 * `getServerSnapshot` (always "" here, matching the shell), then re-renders
 * with the real value once hydration is done. No mismatch, no warning, and the
 * token still arrives on the first frame after mount.
 *
 * The previous implementation polled `getToken()` every second, which also
 * updated the badge up to a second late after the user pasted a token.
 */
const serverSnapshot = "";

function subscribe(onChange: () => void): () => void {
  const unsubscribeToken = subscribeToken(() => onChange());
  // Another tab writing the token is a storage event; same-tab writes are
  // covered by subscribeToken above.
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === "ai-ops.admin-token") onChange();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    unsubscribeToken();
    window.removeEventListener("storage", onStorage);
  };
}

export function useToken(): string {
  return useSyncExternalStore(subscribe, getToken, () => serverSnapshot);
}
