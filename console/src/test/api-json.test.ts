import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, api, setToken } from "../lib/api";

// A misrouted proxy answers /api with the console's own index.html and status
// 200. Before this guard the caller received that HTML as its data and crashed
// with "e.data.filter is not a function", which points at the component rather
// than at the proxy that actually broke.

function respond(body: string, init: { status?: number; contentType?: string } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(body, {
        status: init.status ?? 200,
        headers: { "content-type": init.contentType ?? "text/html" },
      }),
    ),
  );
}

describe("api response parsing", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setToken("");
  });

  it("refuses an HTML body that arrived with status 200", async () => {
    setToken("t");
    respond("<!DOCTYPE html><html><body>console</body></html>");
    await expect(api.get("/api/v1/assets")).rejects.toBeInstanceOf(ApiError);
    await expect(api.get("/api/v1/assets")).rejects.toThrow(/非 JSON/);
  });

  it("keeps JSON single values intact", async () => {
    setToken("t");
    respond("null", { contentType: "application/json" });
    await expect(api.get("/api/v1/anything")).resolves.toBeNull();
  });

  it("still surfaces a service-side error body", async () => {
    setToken("t");
    respond(JSON.stringify({ detail: "Task not found" }), { status: 404, contentType: "application/json" });
    await expect(api.get("/api/v1/tasks/x")).rejects.toThrow(/Task not found/);
  });
});
