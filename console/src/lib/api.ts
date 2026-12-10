// Single place where the console talks to the AI Ops service.
//
// Two rules this module enforces so the UI cannot drift from the backend:
//
//  * The admin token lives only in this module. Every request goes through
//    `request()`, so there is exactly one place that can attach credentials and
//    exactly one place to audit when looking for leaks.
//  * Errors are surfaced as `ApiError` carrying the backend's own message. The
//    service answers 409/422 with a human-readable Chinese `detail`; showing
//    that text is more useful than inventing a client-side message.

export type ApiErrorKind = "unauthorized" | "not-found" | "conflict" | "invalid" | "server" | "network";

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status: number;
  readonly detail: unknown;

  constructor(kind: ApiErrorKind, status: number, message: string, detail?: unknown) {
    super(message);
    this.name = "ApiError";
    this.kind = kind;
    this.status = status;
    this.detail = detail;
  }
}

// sessionStorage, not localStorage: the token survives a refresh but disappears
// when the tab closes, so it does not sit on disk indefinitely. The key is the
// same one earlier builds used for localStorage, which lets readStored() migrate
// a token left behind by an older version and then remove it from disk.
const TOKEN_KEY = "ai-ops.admin-token";

let token = "";
const tokenListeners = new Set<(value: string) => void>();

function readStored(): string {
  if (typeof window === "undefined") return "";
  try {
    const current = window.sessionStorage.getItem(TOKEN_KEY);
    if (current) return current;
    // One-time migration from the old localStorage holder. Leaving it in place
    // would keep the token readable by any script on this origin forever.
    const legacy = window.localStorage.getItem(TOKEN_KEY);
    if (!legacy) return "";
    window.sessionStorage.setItem(TOKEN_KEY, legacy);
    window.localStorage.removeItem(TOKEN_KEY);
    return legacy;
  } catch {
    return "";
  }
}

export function getToken(): string {
  if (!token) token = readStored();
  return token;
}

export function setToken(value: string) {
  token = value.trim();
  if (typeof window !== "undefined") {
    try {
      if (token) window.sessionStorage.setItem(TOKEN_KEY, token);
      else window.sessionStorage.removeItem(TOKEN_KEY);
      // A token saved by this build must not stay behind in localStorage, even
      // if the migration above never ran (fresh profile, storage cleared).
      window.localStorage.removeItem(TOKEN_KEY);
    } catch {
      // Storage can be unavailable in private modes; the in-memory copy still works.
    }
  }
  tokenListeners.forEach((fn) => fn(token));
}

export function subscribeToken(fn: (value: string) => void) {
  tokenListeners.add(fn);
  return () => tokenListeners.delete(fn);
}

// The console is served from the same origin as the API by default. When it is
// not (a separate dev server), VITE_AI_OPS_API_BASE points at the service.
const API_BASE = (import.meta.env?.['VITE_AI_OPS_API_BASE'] ?? "").replace(/\/$/, "");

function kindOf(status: number): ApiErrorKind {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 404) return "not-found";
  if (status === 409) return "conflict";
  if (status === 422 || status === 400) return "invalid";
  return "server";
}

/** FastAPI puts a string in `detail`, or a list of validation objects. */
function messageOf(status: number, body: unknown): string {
  const fallback = `请求失败（HTTP ${status}）`;
  if (!body || typeof body !== "object") return fallback;
  const detail = (body as { detail?: unknown }).detail;
  if (typeof detail === "string" && detail.trim()) return detail;
  if (Array.isArray(detail) && detail.length) {
    const parts = detail
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const entry = item as { loc?: unknown; msg?: unknown };
        const where = Array.isArray(entry.loc) ? entry.loc.slice(1).join(".") : "";
        const msg = typeof entry.msg === "string" ? entry.msg : "";
        if (!msg) return null;
        return where ? `${where}: ${msg}` : msg;
      })
      .filter((part): part is string => Boolean(part));
    if (parts.length) return parts.join("；");
  }
  return fallback;
}

type RequestOptions = {
  method?: string;
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  signal?: AbortSignal;
};

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = "GET", body, query, signal } = options;
  let url = `${API_BASE}${path}`;
  if (query) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) params.set(key, String(value));
    }
    const qs = params.toString();
    if (qs) url += `?${qs}`;
  }

  const headers: Record<string, string> = { Accept: "application/json" };
  const current = getToken();
  if (current) headers['Authorization'] = `Bearer ${current}`;
  if (body !== undefined) headers['Content-Type'] = "application/json";

  const init: RequestInit = { method, headers };
  if (signal) init.signal = signal;
  if (body !== undefined) init.body = JSON.stringify(body);

  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError("network", 0, "无法连接到服务，请检查网络或服务状态", error);
  }

  if (response.status === 204) return undefined as T;

  const text = await response.text();
  let parsed: unknown = undefined;
  let isJson = false;
  if (text) {
    try {
      parsed = JSON.parse(text);
      isJson = true;
    } catch {
      parsed = text;
    }
  }

  if (!response.ok) {
    throw new ApiError(kindOf(response.status), response.status, messageOf(response.status, parsed), parsed);
  }
  // A 200 whose body is an HTML page means the request never reached the
  // service: a reverse proxy sent /api to the console's own index.html. Without
  // this check the caller receives a string where it expects a list and dies
  // with `e.data.filter is not a function` -- a stack trace that names neither
  // the proxy nor the endpoint.
  if (text && !isJson) {
    throw new ApiError(
      "server",
      response.status,
      `服务返回了非 JSON 响应（${path}）：可能是反向代理把 /api 转发到了前端页面`,
      text.slice(0, 200),
    );
  }
  return parsed as T;
}

export const api = {
  get: <T>(path: string, query?: RequestOptions["query"]) => request<T>(path, query ? { query } : {}),
  post: <T>(path: string, body?: unknown) => request<T>(path, { method: "POST", body }),
  put: <T>(path: string, body?: unknown) => request<T>(path, { method: "PUT", body }),
  del: <T>(path: string) => request<T>(path, { method: "DELETE" }),
};
