import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

// Same-origin API proxy.
//
// The console and the service are served from ONE origin so the browser never
// makes a cross-origin call. In dev the vite proxy did this; in a production
// build there is no vite, so the proxy has to live in the server entry or every
// `/api/v1/*` request falls through to the router and comes back as the SPA's
// HTML shell -- which surfaces in the UI as a confusing parse error, not as the
// 401 it actually is.
//
// Only these prefixes are forwarded. Everything else is the console's own.
const PROXY_PREFIXES = ["/api/", "/healthz"];

function proxyTarget(): string {
  return (process.env['AI_OPS_SERVICE_URL'] ?? "http://127.0.0.1:18090").replace(/\/$/, "");
}

function shouldProxy(pathname: string): boolean {
  return PROXY_PREFIXES.some((p) => pathname === p || pathname.startsWith(p));
}

async function proxy(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const target = proxyTarget() + url.pathname + url.search;

  // Request bodies are streamed through untouched: the service validates bytes,
  // and re-serialising JSON here would mask a malformed body as our bug.
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: request.method,
      headers: request.headers,
      body: hasBody ? request.body : undefined,
      // Required by Node's fetch for a streamed body; harmless otherwise.
      ...(hasBody ? { duplex: "half" } : {}),
    } as RequestInit);
  } catch (error) {
    // Name the target and the underlying cause. A bare "502" leaves the
    // operator (and whoever they report it to) guessing whether the service is
    // down, the host is wrong, or the console is broken -- and those three have
    // completely different fixes. The upstream URL carries no secret, so it is
    // safe to return.
    const cause = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    throw new ProxyFailure(target, cause);
  }

  // Copy headers verbatim except the ones describing a body we already decoded.
  const headers = new Headers(upstream.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

/** Carries the failing upstream URL so the 502 body can say what was attempted. */
class ProxyFailure extends Error {
  constructor(readonly target: string, override readonly cause: string) {
    super(`proxy to ${target} failed: ${cause}`);
    this.name = "ProxyFailure";
  }
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    try {
      if (shouldProxy(new URL(request.url).pathname)) {
        try {
          return await proxy(request);
        } catch (error) {
          // The service being down must look like a gateway error, not like the
          // console crashing: the operator needs to tell "service is down" apart
          // from "the page is broken". The body names the upstream and the cause
          // so a 502 screenshot is self-diagnosing instead of a round trip.
          console.error("api proxy failed", error);
          const failure = error instanceof ProxyFailure ? error : null;
          return new Response(
            JSON.stringify({
              detail: "AI Ops 服务不可达（控制台代理失败）",
              upstream: failure?.target ?? proxyTarget(),
              cause: failure?.cause ?? (error instanceof Error ? error.message : String(error)),
              hint: "检查后端容器是否在运行；控制台转发目标见 AI_OPS_SERVICE_URL",
            }),
            { status: 502, headers: { "content-type": "application/json; charset=utf-8" } },
          );
        }
      }
      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      return await normalizeCatastrophicSsrResponse(response);
    } catch (error) {
      console.error(error);
      return new Response(renderErrorPage(), {
        status: 500,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
  },
};
