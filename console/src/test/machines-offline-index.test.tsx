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

import { AssetsPage } from "@/routes/machines.index";
import { setToken } from "@/lib/api";
import type { OfflineAsset } from "@/lib/offline";
import type { Asset } from "@/lib/service";

const NOW = 1796866420;

type Call = { url: string };
let calls: Call[] = [];

const asset = (over: Partial<Asset> = {}): Asset => ({
  id: "bb1",
  name: "blackbox-test",
  allowed_users: ["root"],
  notes: "",
  connection_type: "agent",
  retired_at: null,
  account_notes: {},
  tags: [],
  local_enabled: null,
  health: {
    asset_id: "bb1",
    connection_type: "agent",
    online: true,
    health_state: "healthy",
    execution_state: "idle",
    silent_for: 0.3,
  },
  ...over,
});

const silent = (over: Partial<OfflineAsset> = {}): OfflineAsset => ({
  asset_id: "bb1",
  name: "blackbox-test",
  silent_for: 412.7,
  stage: "event",
  last_seen: NOW - 412,
  ...over,
});

function mock(assets: Asset[], offline: OfflineAsset[]) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls.push({ url });
      const body = url.includes("/api/v1/assets/offline")
        ? offline
        : url.includes("/api/v1/assets")
          ? assets
          : [];
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
}

beforeEach(() => setToken("test-token"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken("");
});

describe("机器列表的静默分级", () => {
  it("replaces 离线 with the tier and duration, and fetches the live view exactly once", async () => {
    mock(
      [
        asset({ id: "bb1", name: "blackbox-test" }),
        asset({ id: "bb2", name: "web-01" }),
        asset({ id: "bb3", name: "calm-01" }),
      ],
      [
        silent({ asset_id: "bb1", name: "blackbox-test", silent_for: 412.7, stage: "event" }),
        silent({ asset_id: "bb2", name: "web-01", silent_for: 96.4, stage: "reminder" }),
      ],
    );

    render(<AssetsPage />);

    // 已确认失联：6 分 52 秒，向下取整。
    expect(await screen.findByText("● 已失联 · 静默 6 分 52 秒")).toBeInTheDocument();
    // 提醒档：1 分 36 秒。
    expect(screen.getByText("● 提醒中 · 静默 1 分 36 秒")).toBeInTheDocument();

    // 汇总横幅可以点击筛选。
    expect(screen.getByText("2 台需要关注")).toBeInTheDocument();
    expect(screen.getByText(/其中 1 台已确认失联/)).toBeInTheDocument();

    // 静默状态只用一次请求拿到，不是每台机器各发一次。
    await waitFor(() => expect(screen.getByText("2 台需要关注")).toBeInTheDocument());
    const offlineCalls = calls.filter((call) => call.url.includes("/api/v1/assets/offline"));
    expect(offlineCalls).toHaveLength(1);
  });

  it("filters down to the silent machines when the summary is clicked", async () => {
    mock(
      [asset({ id: "bb1", name: "blackbox-test" }), asset({ id: "bb3", name: "calm-01" })],
      [silent({ asset_id: "bb1", name: "blackbox-test", silent_for: 96.4, stage: "reminder" })],
    );

    render(<AssetsPage />);
    const executor = await screen.findByRole("region", { name: "执行器" });
    await screen.findByText("calm-01");
    expect(screen.getByText("1 台需要关注")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /1 台需要关注/ }));

    expect(within(executor).queryByText("calm-01")).toBeNull();
    expect(within(executor).getByText("blackbox-test")).toBeInTheDocument();
    expect(within(executor).getByText("● 提醒中 · 静默 1 分 36 秒")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /1 台需要关注/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("says nothing is silent when the live view is empty, and leaves normal rows alone", async () => {
    mock([asset({ id: "bb3", name: "calm-01" })], []);
    render(<AssetsPage />);

    expect(await screen.findByText(/没有正在静默的机器/)).toBeInTheDocument();
    expect(screen.getAllByText("● 正常").length).toBeGreaterThan(0);
  });

  it("counts an agent that never checked in, instead of saying nothing is wrong", async () => {
    // 这台机器注册了但一次心跳都没有：没有 last_seen 可以计时，所以它不会出现在
    // /assets/offline 里。以前列表写「离线」、横幅写「没有问题」，两句话互相打脸。
    mock(
      [
        asset({ id: "bb3", name: "calm-01", health: { ...asset().health!, silent_for: 0.3 } }),
        asset({
          id: "m1host",
          name: "209 本机",
          health: {
            asset_id: "m1host",
            connection_type: "agent",
            online: false,
            health_state: "offline",
            execution_state: null,
            silent_for: null,
            health_source: "agent_heartbeat",
            offline_ttl_seconds: 30,
          },
        }),
      ],
      [],
    );
    render(<AssetsPage />);

    const executor = await screen.findByRole("region", { name: "执行器" });
    expect(await within(executor).findByText("● 从未连上")).toBeInTheDocument();
    // 执行状态栏不能写「失联」（暗示它连上过），也不能写「空闲」。
    expect(within(executor).queryByText("● 失联")).toBeNull();
    expect(screen.getByText(/没有正在静默的机器/)).toBeInTheDocument();
    expect(screen.getByText(/1 台 Agent 注册后从未上报心跳/)).toBeInTheDocument();
    // 阈值来自接口，不是文案里写死的 30。
    expect(screen.getByText(/心跳中断超过 30 秒/)).toBeInTheDocument();
  });

  it("shows 尚未达到提醒阈值 for a machine that is silent but has no tier yet", async () => {
    mock(
      [asset({ id: "bb1", name: "blackbox-test" })],
      [silent({ asset_id: "bb1", name: "blackbox-test", silent_for: 44.6, stage: "unknown" })],
    );
    render(<AssetsPage />);

    const executor = await screen.findByRole("region", { name: "执行器" });
    expect(await within(executor).findByText("blackbox-test")).toBeInTheDocument();
    expect(within(executor).getByText("● 静默中 · 尚未达到提醒阈值")).toBeInTheDocument();
  });
});
