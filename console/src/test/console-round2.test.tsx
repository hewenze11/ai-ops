import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", async () => {
  const actual =
    await vi.importActual<typeof import("@tanstack/react-router")>("@tanstack/react-router");
  return {
    ...actual,
    Link: ({
      to,
      params,
      children,
      ...rest
    }: {
      to: string;
      params?: unknown;
      children: React.ReactNode;
    }) => (
      <a href={to} {...rest}>
        {children}
      </a>
    ),
  };
});

import { ArchiveRoleDialog, RoleDialog } from "@/components/ChatPanel";
import { ConsoleShell } from "@/components/ConsoleShell";
import { PurgeAssetDialog, RetireAssetDialog } from "@/components/AssetDialogs";
import { AssetsPage } from "@/routes/machines.index";
import { LogsPage } from "@/routes/logs";
import { setToken } from "@/lib/api";
import type { Asset } from "@/lib/service";
import { routeTree } from "@/routeTree.gen";

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mockFetch(handler: (method: string, url: string, body: unknown) => Response | undefined) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      return handler(method, url, body) ?? respond({ detail: `unmocked ${method} ${url}` }, 404);
    }),
  );
}

const asset = (over: Partial<Asset> = {}): Asset => ({
  id: "a1",
  name: "web-01",
  allowed_users: ["root"],
  notes: "",
  connection_type: "agent",
  retired_at: null,
  account_notes: {},
  tags: [],
  local_enabled: null,
  health: {
    asset_id: "a1",
    connection_type: "agent",
    online: true,
    health_state: "healthy",
    execution_state: 1,
    silent_for: 0.3,
  },
  ...over,
});

const roleModel = {
  enabled: true,
  model: "m-db",
  provider_mode: "independent",
  vision_enabled: false,
  base_url: "https://p.example/v1",
  max_model_steps: null,
  max_output_tokens: 4096,
  max_context_chars: 300000,
  api_key_configured: true,
};

beforeEach(() => setToken("test-token"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken("");
});

// ------------------------------------------------------------------ navigation

describe("导航：执行并入日志", () => {
  it("顶部导航去掉单独的「执行」，保留「日志」", () => {
    setToken("");
    mockFetch(() => undefined);
    render(
      <ConsoleShell>
        <div />
      </ConsoleShell>,
    );
    const nav = screen.getByRole("navigation");
    expect(within(nav).getByRole("link", { name: "日志" })).toBeInTheDocument();
    expect(within(nav).queryByRole("link", { name: "执行" })).toBeNull();
  });

  it("旧的 /runs 与 /runs/$id 路由仍然可匹配", () => {
    const router = createRouter({ routeTree, context: { queryClient: new QueryClient() } });
    expect(router.matchRoutes("/runs").at(-1)?.routeId).toBe("/runs/");
    expect(router.matchRoutes("/runs/task-1").at(-1)?.routeId).toBe("/runs/$id");
    expect(router.matchRoutes("/logs").at(-1)?.routeId).toBe("/logs");
  });
});

// ------------------------------------------------------------------ roles

describe("角色归档入口", () => {
  it("确认归档时把服务的 409 原因原样展示，不关闭窗口", async () => {
    mockFetch((method, url) =>
      method === "DELETE" && url.endsWith("/api/v1/roles/db")
        ? respond({ detail: "Unbind associated channel identities before archiving" }, 409)
        : undefined,
    );
    const archived = vi.fn();
    const closed = vi.fn();
    render(
      <ArchiveRoleDialog role={{ id: "db", name: "DBA" }} onClose={closed} onArchived={archived} />,
    );

    // 后果说明先给清楚：历史保留、条件不满足会被拒绝
    expect(screen.getByText(/历史对话与轮次、审计记录/)).toBeInTheDocument();
    expect(screen.getByText(/渠道身份/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "归档角色" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Unbind associated channel identities before archiving",
    );
    expect(archived).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
  });

  it("归档成功后回调刷新并关闭", async () => {
    mockFetch((method, url) =>
      method === "DELETE" && url.endsWith("/api/v1/roles/db")
        ? respond({ archived: true, retired_at: 1, history_retained: true })
        : undefined,
    );
    const archived = vi.fn();
    const closed = vi.fn();
    render(
      <ArchiveRoleDialog role={{ id: "db", name: "DBA" }} onClose={closed} onArchived={archived} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "归档角色" }));
    await waitFor(() => expect(archived).toHaveBeenCalled());
    expect(closed).toHaveBeenCalled();
  });

  it("角色配置对话框编辑时提供「归档角色…」入口，点击进入确认", async () => {
    mockFetch((method, url) =>
      method === "GET" && url.endsWith("/api/v1/roles/db/model") ? respond(roleModel) : undefined,
    );
    render(
      <RoleDialog
        draft={{
          id: "db",
          name: "DBA",
          prompt: "p",
          model: "",
          baseUrl: "",
          apiKey: "",
          enabled: true,
        }}
        editing
        existing={[]}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );
    const entry = screen.getByRole("button", { name: /归档角色/ });
    fireEvent.click(entry);
    expect(screen.getByRole("alertdialog", { name: /归档角色「DBA」/ })).toBeInTheDocument();
  });
});

// ------------------------------------------------------------------ assets

describe("机器移除 / 彻底删除", () => {
  it("归档前可填写说明，提交到 retire 接口", async () => {
    mockFetch((method, url) =>
      method === "POST" && url.endsWith("/api/v1/assets/a1/retire")
        ? respond({ asset_id: "a1", retired: true, history_retained: true })
        : undefined,
    );
    const done = vi.fn();
    render(<RetireAssetDialog asset={asset()} onClose={() => {}} onDone={done} />);
    expect(screen.getByText(/历史记录/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("归档说明（可选）"), {
      target: { value: "机器已下线" },
    });
    fireEvent.click(screen.getByRole("button", { name: "归档机器" }));
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(calls.find((c) => c.url.endsWith("/retire"))?.body).toEqual({ note: "机器已下线" });
  });

  it("彻底删除须输入机器 ID 才解锁，并回显服务的 409", async () => {
    mockFetch((method, url) =>
      method === "POST" && url.endsWith("/api/v1/assets/a1/purge")
        ? respond(
            { detail: "Asset has unresolved executions; resolve or abandon them first: task-9" },
            409,
          )
        : undefined,
    );
    const done = vi.fn();
    render(<PurgeAssetDialog asset={asset()} onClose={() => {}} onDone={done} />);
    const confirm = screen.getByRole("button", { name: "彻底删除" });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/请输入机器 ID/), { target: { value: "a2" } });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/请输入机器 ID/), { target: { value: "a1" } });
    expect(confirm).not.toBeDisabled();
    fireEvent.click(confirm);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "resolve or abandon them first: task-9",
    );
    expect(calls.find((c) => c.url.endsWith("/purge"))?.body).toEqual({ confirm_asset_id: "a1" });
    expect(done).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------ machines page

describe("机器页分组、命名与编号", () => {
  const pageAssets = [
    asset({ id: "agent-1", name: "agent-a" }),
    asset({ id: "agent-2", name: "agent-b" }),
    asset({ id: "ssh-1", name: "ssh-a", connection_type: "ssh", health: null }),
    asset({ id: "local-1", name: "local-host", connection_type: "local", health: null }),
  ];

  function mockPage(assets: Asset[]) {
    mockFetch((_method, url) => {
      if (url.includes("/api/v1/assets/offline")) return respond([]);
      if (url.includes("/api/v1/assets")) return respond(assets);
      return undefined;
    });
  }

  it("SSH 宿主机在上、执行器在下，标题括号计数，左侧列顺序编号，列为「服务器用户账号」", async () => {
    mockPage(pageAssets);
    render(<AssetsPage />);

    const ssh = await screen.findByRole("region", { name: "SSH 宿主机" });
    const exec = screen.getByRole("region", { name: "执行器" });
    const local = screen.getByRole("region", { name: "本机环境" });
    expect(ssh.compareDocumentPosition(exec) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(exec.compareDocumentPosition(local) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    expect(within(ssh).getByRole("heading", { level: 2 })).toHaveTextContent("SSH 宿主机（1）");
    expect(within(exec).getByRole("heading", { level: 2 })).toHaveTextContent("执行器（2）");
    expect(within(local).getByRole("heading", { level: 2 })).toHaveTextContent("本机环境（1）");

    const table = within(exec).getByRole("table");
    expect(within(table).getByRole("columnheader", { name: "服务器用户账号" })).toBeInTheDocument();
    expect(within(table).queryByRole("columnheader", { name: "连接类型" })).toBeNull();
    expect(within(table).queryByRole("columnheader", { name: "允许账号" })).toBeNull();

    const rows = within(table).getAllByRole("row").slice(1);
    expect(within(rows[0]!).getByText("1")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("2")).toBeInTheDocument();
    // SSH 卡片左侧也有顺序编号
    expect(within(ssh).getByText("1")).toBeInTheDocument();
  });

  it("列表行里的「移除」打开归档确认并调用 retire", async () => {
    mockPage([asset({ id: "agent-1", name: "agent-a" })]);
    mockFetch((method, url) => {
      if (url.includes("/api/v1/assets/offline")) return respond([]);
      if (method === "POST" && url.endsWith("/api/v1/assets/agent-1/retire"))
        return respond({ asset_id: "agent-1", retired: true, history_retained: true });
      if (url.includes("/api/v1/assets"))
        return respond([asset({ id: "agent-1", name: "agent-a" })]);
      return undefined;
    });
    render(<AssetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "移除机器 agent-a" }));
    expect(screen.getByRole("alertdialog", { name: /归档机器「agent-a」/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "归档机器" }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/retire"))).toBe(true),
    );
  });

  it("已归档的机器单独成组，提供「恢复」与「彻底删除」", async () => {
    mockPage([
      asset({ id: "agent-1", name: "agent-a" }),
      asset({ id: "old-1", name: "old-box", retired_at: 1765000000, health: null }),
    ]);
    render(<AssetsPage />);
    const archived = await screen.findByRole("region", { name: "已归档" });
    expect(within(archived).getByText("old-box")).toBeInTheDocument();
    expect(within(archived).getByRole("button", { name: "恢复机器 old-box" })).toBeInTheDocument();
    expect(
      within(archived).getByRole("button", { name: "彻底删除机器 old-box" }),
    ).toBeInTheDocument();
    // 已归档的不算进在用分组
    const exec = screen.getByRole("region", { name: "执行器" });
    expect(within(exec).queryByText("old-box")).toBeNull();
  });
});

// ------------------------------------------------------------------ logs page

describe("日志页：同一工具条与执行记录", () => {
  const task = {
    id: "task-1",
    role_id: "sre",
    asset_id: "web-01",
    state: "succeeded",
    payload: {
      asset_id: "web-01",
      reason: "重启 nginx",
      steps: [{ action: "service.restart", params: { unit: "nginx" } }],
    },
    result: null,
    previewed: false,
    turn_id: null,
    created_at: 1765000000,
    updated_at: 1765000000,
  };

  it("筛选控件在同一个工具条里；切到执行记录后展开可看完整执行步骤", async () => {
    mockFetch((method, url) => {
      if (url.includes("/api/v1/roles"))
        return respond([
          { id: "sre", name: "SRE", prompt: "", has_prompt: true, retired_at: null },
        ]);
      if (url.includes("/api/v1/assets/offline")) return respond([]);
      if (url.includes("/api/v1/assets")) return respond([]);
      if (url.includes("/api/v1/logs/groups"))
        return respond({
          items: [],
          next_before: null,
          timezone: "Asia/Shanghai",
          snapshot_seq: 0,
        });
      if (url.includes("/api/v1/logs/heartbeats"))
        return respond({ items: [], next_before: null, retention_hours: 24, ttl_seconds: 30 });
      if (url.includes("/api/v1/logs")) return respond({ items: [], next_before: null });
      if (url.includes("/api/v1/console/tasks")) return respond([task]);
      if (url.includes("/api/v1/tasks/task-1")) return respond({ ...task, previews: [] });
      return undefined;
    });
    render(<LogsPage />);

    const toolbar = await screen.findByRole("search", { name: "筛选日志" });
    expect(within(toolbar).getByLabelText("搜索日志")).toBeInTheDocument();
    expect(within(toolbar).getAllByRole("combobox")).toHaveLength(4);
    expect(within(toolbar).getByLabelText("按类别")).toBeInTheDocument();
    expect(within(toolbar).getByLabelText("按角色")).toBeInTheDocument();
    expect(within(toolbar).getByLabelText("按机器")).toBeInTheDocument();
    expect(within(toolbar).getByLabelText("按级别")).toBeInTheDocument();
    expect(within(toolbar).getByRole("button", { name: "常规日志时间范围" })).toBeInTheDocument();
    expect(within(toolbar).getByRole("button", { name: /实时输出/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "执行记录" }));
    const toggle = await screen.findByRole("button", { name: /展开执行任务 task-1/ });
    fireEvent.click(toggle);

    // 复用 /runs/$id 的明细：变更集、步骤 action
    expect(await screen.findByText("变更集")).toBeInTheDocument();
    expect(screen.getAllByText("service.restart").length).toBeGreaterThan(0);
    expect(screen.getByText("执行步骤")).toBeInTheDocument();
    expect(screen.getAllByText(/重启 nginx/).length).toBeGreaterThan(0);
    expect(calls.some((c) => c.url.includes("/api/v1/tasks/task-1"))).toBe(true);

    // 收起后明细消失
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(screen.queryByText("执行步骤")).toBeNull();
  });
});
