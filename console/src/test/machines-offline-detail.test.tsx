import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 详情页的 OfflineRecord 只依赖 useService，不依赖路由；直接渲染区块，
// 让测试看的是真实数据流（详情 + 审计两个请求）而不是拼出来的 props。
import { OfflineRecord } from "@/components/OfflineRecord";
import { setToken } from "@/lib/api";
import type { OfflineEvent } from "@/lib/offline";
import type { Health } from "@/lib/service";

type Call = { url: string };

let calls: Call[] = [];

const NOW = 1796866420;

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** 审计流按 URL 里的 entity_id 回一台机器的记录，其它情况回空。 */
function mockService(options: { audit: unknown[]; auditStatus?: number; auditDetail?: string }) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls.push({ url });
      if (url.includes("/api/v1/audit")) {
        if (options.auditStatus && options.auditStatus !== 200) {
          return respond(
            { detail: options.auditDetail ?? "audit unavailable" },
            options.auditStatus,
          );
        }
        return respond(options.audit);
      }
      return respond([]);
    }),
  );
}

const health = (over: Partial<Health> = {}): Health => ({
  asset_id: "bb1",
  connection_type: "agent",
  online: false,
  health_state: "silent",
  execution_state: null,
  health_source: "agent_heartbeat",
  silent_for: 412.7,
  offline_ttl_seconds: 30,
  offline_tiers_seconds: { reminder: 90, event: 300 },
  ...over,
});

const ledger = (over: Partial<OfflineEvent> = {}): OfflineEvent => ({
  seq: 12,
  id: "evt-1",
  asset_id: "bb1",
  silent_for: 312.4,
  last_seen: NOW - 312,
  emitted_at: NOW - 8,
  delivered: 1,
  tier: "event",
  ...over,
});

beforeEach(() => setToken("test-token"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken("");
});

describe("机器详情的失联记录", () => {
  it("renders both tiers from the audit stream with their duration, time and queue state", async () => {
    mockService({
      audit: [
        {
          seq: 301,
          event: "asset.offline_detected",
          entity_id: "bb1",
          actor: "service",
          created_at: NOW - 8,
          details: { silent_for: 312.4, event_id: "evt-1", tier: "event" },
        },
        {
          seq: 300,
          event: "asset.offline_queued",
          entity_id: "bb1",
          actor: "service",
          created_at: NOW - 8,
          details: { event_id: "evt-1", channel: "webhook", tier: "event" },
        },
        {
          seq: 210,
          event: "asset.offline_reminder",
          entity_id: "bb1",
          actor: "service",
          created_at: NOW - 1800,
          details: { silent_for: 96.4, event_id: "evt-0", tier: "reminder" },
        },
      ],
    });

    render(<OfflineRecord assetId="bb1" health={health()} current={[ledger()]} />);

    // 两档都在，且各自有名字——不是只靠颜色区分。
    const list = await screen.findByRole("list", { name: "失联与提醒记录" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);

    const event = rows[0] as HTMLElement;
    expect(within(event).getByText("失联事件")).toBeInTheDocument();
    // 312.4 秒向下取整：5 分 12 秒，不显示小数。
    expect(within(event).getByText("静默 5 分 12 秒")).toBeInTheDocument();
    // 审计里的入队记录配上了这条事件。
    expect(within(event).getByText(/已排入推送队列/)).toBeInTheDocument();

    const reminder = rows[1] as HTMLElement;
    expect(within(reminder).getByText("提醒")).toBeInTheDocument();
    expect(within(reminder).getByText("静默 1 分 36 秒")).toBeInTheDocument();
    // 提醒没有对应的 asset.offline_queued：照实说没入队，而不是猜"已送达"。
    expect(within(reminder).getByText(/未排入推送队列/)).toBeInTheDocument();

    // 悬停给绝对时间。
    const stamp = within(event).getByTitle(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(stamp).toBeInTheDocument();

    // 当前仍在静默：说清秒数与档位，档位来自账本的 tier。
    const status = screen.getByRole("status");
    expect(within(status).getByText("当前已静默 6 分 52 秒")).toBeInTheDocument();
    expect(within(status).getByText("失联事件")).toBeInTheDocument();

    // 详情请求与审计请求并行发出，各一次。
    expect(calls.filter((call) => call.url.includes("/api/v1/audit"))).toHaveLength(1);
    expect(calls[0]?.url).toContain("event_prefix=asset.offline");
    expect(calls[0]?.url).toContain("entity_id=bb1");
    expect(calls[0]?.url).toContain("before=");
  });

  it("says the silence has not reached the reminder tier instead of inventing a tier", async () => {
    mockService({ audit: [] });
    render(<OfflineRecord assetId="bb1" health={health({ silent_for: 47.2 })} current={[]} />);

    const status = await screen.findByRole("status");
    expect(within(status).getByText("当前已静默 47 秒")).toBeInTheDocument();
    expect(within(status).getByText("尚未达到提醒阈值")).toBeInTheDocument();
    // 静默但还没有档位记录：不编档位，也不把空历史说成"从未失联"。
    expect(within(status).queryByText("提醒")).toBeNull();
    expect(screen.getByText("这段沉默还没有产生任何档位记录。")).toBeInTheDocument();
  });

  it("explains the thresholds in the empty state when the machine has no history", async () => {
    mockService({ audit: [] });
    render(
      <OfflineRecord
        assetId="bb1"
        health={health({ online: true, silent_for: 0.4 })}
        current={[]}
      />,
    );

    expect(await screen.findByText("这台机器没有失联历史")).toBeInTheDocument();
    expect(screen.getByText(/30 秒/, { exact: false })).toBeInTheDocument();
    expect(screen.getByText(/90 秒/, { exact: false })).toBeInTheDocument();
    expect(screen.getByText(/300 秒/, { exact: false })).toBeInTheDocument();
  });

  it("does not state a threshold it was not told, when the service omits them", async () => {
    mockService({ audit: [] });
    // 老版本服务端的响应：没有阈值字段。`delete` 而不是传 undefined，因为
    // 仓库开了 exactOptionalPropertyTypes。
    const bare = health({ online: true, silent_for: 0.4 });
    delete bare.offline_ttl_seconds;
    delete bare.offline_tiers_seconds;
    render(<OfflineRecord assetId="bb1" health={bare} current={[]} />);

    expect(await screen.findByText("这台机器没有失联历史")).toBeInTheDocument();
    // 服务端没给数字就不编：只说档位。写了 90/300 就成了会随时间变假的谎。
    expect(screen.queryByText(/90 秒/)).toBeNull();
    expect(screen.queryByText(/300 秒/)).toBeNull();
    expect(screen.getByText(/更久之后升为「失联事件」/, { exact: false })).toBeInTheDocument();
  });

  it("keeps history visible after recovery and says the last outage is over", async () => {
    mockService({
      audit: [
        {
          seq: 44,
          event: "asset.offline_detected",
          entity_id: "bb1",
          actor: "service",
          created_at: NOW - 7200,
          details: { silent_for: 610, event_id: "evt-9" }, // 老记录没有 tier：按事件名推断
        },
      ],
    });
    render(
      <OfflineRecord
        assetId="bb1"
        health={health({ online: true, silent_for: 0.2 })}
        current={[]}
      />,
    );

    expect(await screen.findByText(/最近一次失联已经恢复/)).toBeInTheDocument();
    const list = screen.getByRole("list", { name: "失联与提醒记录" });
    expect(within(list).getByText("失联事件")).toBeInTheDocument();
    expect(within(list).getByText("静默 10 分 10 秒")).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("fails only the record block when the audit request breaks", async () => {
    mockService({ audit: [], auditStatus: 500, auditDetail: "审计库不可用" });
    render(<OfflineRecord assetId="bb1" health={health()} current={[ledger()]} />);

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText(/审计库不可用/)).toBeInTheDocument();
    // 当前静默的结论不依赖审计流，仍在页面上。
    expect(screen.getByRole("status")).toBeInTheDocument();
  });
});

describe("从未上报心跳的机器", () => {
  it("says so instead of claiming it was never offline", async () => {
    mockService({ audit: [] });
    render(
      <OfflineRecord
        assetId="m1host"
        health={health({ asset_id: "m1host", online: false, silent_for: null })}
        current={[]}
      />,
    );

    expect(await screen.findByText("这台机器一次都没有上报过心跳")).toBeInTheDocument();
    // 「没有失联历史」会被读成「一直好好的」，那是另一种说法。
    expect(screen.queryByText("这台机器没有失联历史")).toBeNull();
  });
});
