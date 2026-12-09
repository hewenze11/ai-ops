import { QueryClient } from "@tanstack/react-query";
import { createRouter, rootRouteId } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RoleDialog } from "@/components/ChatPanel";
import { setToken } from "@/lib/api";
import { inRange, levelOf, mergeNewest } from "@/lib/log-view";
import { boundLists, diffRules, lineages, modesUsing, parseHosts, validateRules } from "@/lib/namelist-view";
import type { Bindings, Mode, NameList } from "@/lib/service";
import { routeTree } from "@/routeTree.gen";

// ------------------------------------------------------------------ fixtures

const mode = (over: Partial<Mode>): Mode => ({
  id: "readonly", name: "只读模式", description: "", base_mode: null, base_behavior: "readonly",
  builtin: true, forkable: true, readonly_list: null, write_list: null, deny_list: null, ...over,
});
const list = (over: Partial<NameList>): NameList => ({
  id: "l1", kind: "readonly", name: "ro", version: 1, parent_id: null, created_at: 1, retired_at: null, rules: [], ...over,
});

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];

function mockFetch(routes: Record<string, (body: unknown) => unknown>) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    const key = `${method} ${url.split("?")[0]}`;
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ detail: `unmocked ${key}` }), { status: 404 });
    return new Response(JSON.stringify(handler(body) ?? {}), { status: 200 });
  }));
}

beforeEach(() => setToken("test-token"));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); setToken(""); });

// ------------------------------------------------------------------ routing

describe("navigation", () => {
  it("has no standalone inbox page any more", () => {
    const router = createRouter({ routeTree, context: { queryClient: new QueryClient() } });
    const ids = router.matchRoutes("/inbox").map((m) => m.routeId);
    expect(ids).not.toContain("/inbox");
    expect(router.matchRoutes("/logs").at(-1)?.routeId).toBe("/logs");
    expect(router.matchRoutes("/credentials/host~connector-login").at(-1)?.routeId).toBe("/credentials/$id");
    expect(router.matchRoutes("/").at(-1)?.routeId).not.toBe(rootRouteId);
  });
});

// ------------------------------------------------------------------ roles

const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("role dialog: every role uses its own provider", () => {
  it("creates a role atomically with provider_mode independent and its own key", async () => {
    mockFetch({
      "POST /api/v1/console/roles": () => ({ id: "sre", name: "SRE" }),
      "PUT /api/v1/roles/sre": () => ({ id: "sre" }),
    });
    const saved = vi.fn();
    render(<RoleDialog draft={{ id: "", name: "", prompt: "", model: "", baseUrl: "", apiKey: "", enabled: true }} editing={false} existing={[]} onClose={() => {}} onSaved={saved} />);
    expect(screen.queryByText(/继承全局默认/)).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("sre / db-admin"), { target: { value: "sre" } });
    fireEvent.change(screen.getAllByRole("textbox")[1]!, { target: { value: "SRE" } });
    fireEvent.change(screen.getByPlaceholderText(/始终用中文回答/), { target: { value: "be careful" } });

    // Missing key is refused client-side: no global fallback exists.
    fill("接口地址", "https://api.example.com/v1");
    fill("模型名称", "m-1");
    fireEvent.click(screen.getByRole("button", { name: "创建角色" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("API Key");
    expect(calls).toHaveLength(0);

    fill("API Key", "sk-role-own");
    fireEvent.click(screen.getByRole("button", { name: "创建角色" }));
    await waitFor(() => expect(saved).toHaveBeenCalled());
    const create = calls.find((c) => c.url.endsWith("/api/v1/console/roles"))!;
    expect(create.body).toEqual({
      id: "sre", name: "SRE",
      model: { provider_mode: "independent", enabled: true, base_url: "https://api.example.com/v1", model: "m-1", api_key: "sk-role-own" },
    });
    expect(calls.find((c) => c.url.endsWith("/api/v1/roles/sre"))?.body).toEqual({ prompt: "be careful" });
  });

  it("editing with an empty key keeps the role's own key and never sends api_key", async () => {
    mockFetch({
      "GET /api/v1/roles/db/model": () => ({ enabled: true, model: "m-db", provider_mode: "independent", vision_enabled: false, base_url: "https://p.example/v1", max_model_steps: null, max_output_tokens: 4096, max_context_chars: 300000, api_key_configured: true }),
      "PUT /api/v1/roles/db": () => ({}),
      "PUT /api/v1/roles/db/model": () => ({}),
    });
    const saved = vi.fn();
    render(<RoleDialog draft={{ id: "db", name: "DBA", prompt: "p", model: "", baseUrl: "", apiKey: "", enabled: true }} editing existing={[]} onClose={() => {}} onSaved={saved} />);
    await waitFor(() => expect(screen.getByLabelText("接口地址")).toHaveValue("https://p.example/v1"));
    expect(screen.getByLabelText("API Key")).toHaveAttribute("placeholder", "留空保留该角色已保存的 Key");
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
    await waitFor(() => expect(saved).toHaveBeenCalled());
    const put = calls.find((c) => c.method === "PUT" && c.url.endsWith("/model"))!;
    expect(put.body).toMatchObject({ provider_mode: "independent", base_url: "https://p.example/v1", model: "m-db", max_output_tokens: 4096, max_context_chars: 300000 });
    expect(put.body).not.toHaveProperty("api_key");
  });

  it("a legacy inherit role without its own key must enter one", async () => {
    mockFetch({
      "GET /api/v1/roles/old/model": () => ({ enabled: true, model: "", provider_mode: "inherit", vision_enabled: false, base_url: "", max_model_steps: null, max_output_tokens: 2048, max_context_chars: 250000, api_key_configured: false }),
    });
    render(<RoleDialog draft={{ id: "old", name: "Old", prompt: "p", model: "", baseUrl: "", apiKey: "", enabled: true }} editing existing={[]} onClose={() => {}} onSaved={() => {}} />);
    expect(await screen.findByText(/旧版“继承全局”配置/)).toBeInTheDocument();
    fill("接口地址", "https://p.example/v1");
    fill("模型名称", "m");
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("不会使用全局 Key");
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ modes & lists

describe("mode bindings", () => {
  const bindings: Bindings = { readonly: { readonly_list: "ro-1", write_list: "wr-1", deny_list: null } };
  it("reads built-in bindings from the binding table and derived ones from the mode row", () => {
    expect(boundLists(mode({}), bindings)).toEqual({ readonly_list: "ro-1", write_list: "wr-1", deny_list: null });
    const derived = mode({ id: "ro-x", builtin: false, forkable: false, base_mode: "readonly", readonly_list: "ro-2" });
    expect(boundLists(derived, bindings).readonly_list).toBe("ro-2");
    expect(modesUsing("ro-2", [mode({}), derived], bindings).map((m) => m.id)).toEqual(["ro-x"]);
  });
});

describe("name-list versions", () => {
  it("groups versions by parent chain, newest first", () => {
    const v1 = list({ id: "a1", created_at: 1 });
    const v2 = list({ id: "a2", version: 2, parent_id: "a1", created_at: 2 });
    const v3 = list({ id: "a3", version: 3, parent_id: "a2", created_at: 3 });
    const other = list({ id: "b1", created_at: 5 });
    const groups = lineages([v1, v3, other, v2]);
    expect(groups.map((g) => g.map((l) => l.id))).toEqual([["b1"], ["a3", "a2", "a1"]]);
  });
  it("diffs rules between versions", () => {
    const r = (rule_id: string, action: string) => ({ rule_id, action, hosts: [], note: "" });
    expect(diffRules([r("a", "x"), r("b", "y")], [r("a", "x2"), r("c", "z")])).toEqual({ added: ["c"], removed: ["b"], changed: ["a"] });
  });
  it("validates rules like the service does", () => {
    expect(validateRules([{ rule_id: "a", action: "x", hosts: [], note: "" }, { rule_id: "a", action: "y", hosts: [], note: "" }])).toMatch("重复");
    expect(validateRules([{ rule_id: "a", action: "", hosts: [], note: "" }])).toMatch("缺少动作");
    expect(validateRules([{ rule_id: "a", action: "svc.restart", hosts: parseHosts("prod, web，prod"), note: "" }])).toBeNull();
    expect(parseHosts("prod, web，prod")).toEqual(["prod", "web"]);
  });
});

// ------------------------------------------------------------------ logs

describe("log filtering", () => {
  it("derives a level from the event name", () => {
    expect(levelOf({ kind: "task", event: "failed" })).toBe("ERROR");
    expect(levelOf({ kind: "audit", event: "task.rejected" })).toBe("ERROR");
    expect(levelOf({ kind: "task", event: "awaiting_approval" })).toBe("WARN");
    expect(levelOf({ kind: "alarm", event: "received" })).toBe("WARN");
    expect(levelOf({ kind: "task", event: "completed" })).toBe("INFO");
  });
  it("filters by a datetime-local range with an inclusive end minute", () => {
    const at = new Date("2026-10-27T10:30:30").getTime() / 1000;
    expect(inRange(at, "2026-10-27T10:30", "2026-10-27T10:30")).toBe(true);
    expect(inRange(at, "2026-10-27T10:31", "")).toBe(false);
    expect(inRange(at, "", "2026-10-27T10:29")).toBe(false);
    expect(inRange(at, "", "")).toBe(true);
  });
  it("live merge prepends only unseen rows", () => {
    const merged = mergeNewest([{ id: "b", timestamp: 2 }, { id: "a", timestamp: 1 }], [{ id: "a", timestamp: 1 }]);
    expect(merged.map((r) => r.id)).toEqual(["b", "a"]);
  });
});
