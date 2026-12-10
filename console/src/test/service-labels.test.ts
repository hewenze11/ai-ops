import { describe, expect, it } from "vitest";

import { executionText, healthText } from "@/lib/service";

/**
 * 这两张表是「服务端的枚举不要摊到用户面前」的唯一出口。
 *
 * 回归背景：状态卡里 `health_state` 直接渲染，页面上出现过英文 `offline`；
 * 执行状态拿数字去和 `"busy"` 比，永远不成立，于是每台机器都显示「空闲」。
 */
describe("状态文案", () => {
  it("never shows the raw health enum", () => {
    const base = {
      asset_id: "a",
      connection_type: "agent",
      online: false,
      health_state: "offline",
      execution_state: null,
    };
    expect(healthText(base)).toBe("离线");
    expect(healthText({ ...base, health_state: "degraded" })).toBe("告警");
    expect(healthText({ ...base, online: true, health_state: "healthy" })).toBe("正常");
    // 服务端加了新枚举而前端不认识时，宁可原样透出，也不要说成「正常」。
    expect(healthText({ ...base, health_state: "quarantined" })).toBe("quarantined");
  });

  it("maps the execution codes the service actually sends", () => {
    const base = {
      asset_id: "a",
      connection_type: "agent",
      online: true,
      health_state: "healthy",
      execution_state: 1,
    };
    expect(executionText(base)).toBe("空闲");
    expect(executionText({ ...base, execution_state: 2 })).toBe("工作");
    expect(executionText({ ...base, execution_state: 3 })).toBe("被其他控制器占用");
    expect(executionText({ ...base, execution_state: 4 })).toBe("状态已过期");
    expect(executionText({ ...base, execution_state: null })).toBe("—");
  });

  it("says a machine never checked in rather than calling it offline", () => {
    const never = {
      asset_id: "m1",
      connection_type: "agent",
      online: false,
      health_state: "offline",
      execution_state: null,
      health_source: "agent_heartbeat",
      silent_for: null,
    };
    expect(healthText(never)).toBe("从未上报心跳");
    expect(executionText(never)).toBe("—");
  });
});
