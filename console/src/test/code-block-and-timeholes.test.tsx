import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { CodeBlock } from "@/components/CodeBlock";
import { BlackBoxBody, TimeGapSummary } from "@/components/BlackBox";
import { isLargeText, jsonText } from "@/lib/code-text";
import { timeHoles } from "@/lib/blackbox-time";
import type { BlackBoxSample, BlackBoxView } from "@/lib/service";

afterEach(() => cleanup());

const sample = (seq: number, at: number): BlackBoxSample => ({
  seq,
  at,
  received_at: at,
  load1: 0.4,
  mem_used_pct: 41,
  uptime_s: 9000,
  activity: "idle",
});

describe("CodeBlock", () => {
  const bigJson = JSON.stringify(
    Array.from({ length: 300 }, (_, index) => ({
      path: `/etc/conf.d/${index}.conf`,
      bytes: index * 7,
    })),
    null,
    2,
  );

  it("treats a 73KB-shaped blob as large and a short one as not", () => {
    expect(isLargeText(bigJson)).toBe(true);
    expect(isLargeText('{\n  "path": "/etc/x"\n}')).toBe(false);
    // An `edits` array is also large via byte count even if it were one line.
    expect(
      isLargeText(JSON.stringify({ edits: Array.from({ length: 400 }, () => "x".repeat(20)) })),
    ).toBe(true);
    expect(jsonText({ a: 1 })).toBe('{\n  "a": 1\n}');
  });

  it("renders small content inline, with no expand control to learn", () => {
    render(
      <CodeBlock value={'{\n  "path": "/etc/nginx/nginx.conf"\n}'} title="入参" language="JSON" />,
    );
    expect(screen.getByText(/"path": "\/etc\/nginx\/nginx.conf"/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /展开/ })).toBeNull();
  });

  it("keeps a large block collapsed: summary and button only, no body in the DOM", () => {
    render(<CodeBlock value={bigJson} title="第 1 步入参" language="JSON" />);

    const toggle = screen.getByRole("button", { name: /展开 第 1 步入参/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAttribute("aria-controls");

    // The summary states size, and the payload is genuinely absent.
    expect(screen.getByText(/行 \/ .*KB|行 \/ .*MB|行 \/ .*B/)).toBeInTheDocument();
    expect(document.querySelector("pre")).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("/etc/conf.d/299.conf");
  });

  it("expands into a capped scroller and collapses again", () => {
    render(<CodeBlock value={bigJson} title="第 1 步入参" language="JSON" />);

    fireEvent.click(screen.getByRole("button", { name: /展开 第 1 步入参/ }));

    const body = document.querySelector("pre");
    expect(body).not.toBeNull();
    // One long line per row and a height cap, so text cannot stretch the page.
    expect(body).toHaveClass("whitespace-pre");
    expect(body).toHaveClass("max-h-[60vh]");
    expect(screen.getByRole("button", { name: /收起/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/\/etc\/conf\.d\/299\.conf/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /收起/ }));
    expect(document.querySelector("pre")).toBeNull();
  });
});

describe("black box time holes", () => {
  it("finds the freeze where seqs stay adjacent but the clock jumps", () => {
    // Normal cadence is 15s; between seq 202 and 203 the agent was dead for
    // 5m27s. No seq number is missing, which is why gap_ranges stayed empty.
    const samples = [
      sample(200, 1_000_000),
      sample(201, 1_000_015),
      sample(202, 1_000_030),
      sample(203, 1_000_030 + 327),
      sample(204, 1_000_030 + 327 + 15),
      sample(205, 1_000_030 + 327 + 30),
    ];
    expect(timeHoles(samples)).toEqual([{ fromSeq: 202, toSeq: 203, seconds: 327 }]);
  });

  it("falls back to the 15s spool cadence when there are too few deltas for a median", () => {
    // Two samples: the only delta might BE the hole, so a median of it would
    // hide the very incident this exists to find.
    expect(timeHoles([sample(1, 1000), sample(2, 1000 + 327)])).toEqual([
      { fromSeq: 1, toSeq: 2, seconds: 327 },
    ]);
    // ...but a single ordinary 15s step is still not a hole.
    expect(timeHoles([sample(1, 1000), sample(2, 1015)])).toEqual([]);
  });

  it("does not invent a hole from ordinary jitter or from a missing seq", () => {
    const jitter = [sample(1, 500), sample(2, 516), sample(3, 531), sample(4, 549)];
    expect(timeHoles(jitter)).toEqual([]);

    // A gap in seq numbers is a lost-data gap, not a silence: the deltas stay
    // at one cadence because the clock kept ticking while rows were dropped.
    const dropped = [sample(1, 500), sample(2, 515), sample(9, 530), sample(10, 545)];
    expect(timeHoles(dropped)).toEqual([]);
  });

  it("says lost rows and silence separately, and never claims 无断档", () => {
    const { container } = render(
      <TimeGapSummary gaps={[]} holes={[{ fromSeq: 202, toSeq: 203, seconds: 327 }]} />,
    );
    const text = container.textContent ?? "";
    expect(text).toContain("丢数据 0 段（序号缺失）");
    expect(text).toContain("沉默 1 段（序号连续但时间跳跃，最长 5 分 27 秒）");
    expect(text).not.toContain("无断档");
    // Screen readers get the per-hole detail, not just the count.
    expect(text).toContain("seq 202 到 203 之间无采样 5 分 27 秒");
  });

  it("renders the real incident: continuous seqs, a 5m27s hole on the chart", () => {
    const base = 1_700_000_000;
    const samples: BlackBoxSample[] = [
      sample(200, base),
      sample(201, base + 15),
      sample(202, base + 30),
      sample(203, base + 30 + 327),
      sample(204, base + 30 + 327 + 15),
    ];
    const view: BlackBoxView = {
      samples,
      events: [
        { seq: 202, at: base + 30, received_at: base + 30, kind: "agent_killed", detail: null },
      ],
      samples_seen: samples.length,
      gap_ranges: [],
      oldest_seq: 200,
      newest_seq: 204,
      silent_for: 15,
    };

    const { container } = render(<BlackBoxBody data={view} />);
    const text = (container.textContent ?? "").replace(/\s+/g, "");

    // The old panel said "无断档" here. Both numbers are stated, separately:
    // once in the stat row, once in the summary line above the chart.
    expect(text).toContain("丢数据0段（序号缺失）");
    expect(
      text.match(/沉默1段（序号连续但时间跳跃，最长5分27秒）/g)?.length ?? 0,
    ).toBeGreaterThanOrEqual(1);
    expect(text).not.toContain("无断档");

    // The hole has an accessible mark naming both seqs and the duration — on
    // the chart and again on the activity band.
    const marks = screen.getAllByRole("img", { name: /seq 202→203 之间 无采样 5 分 27 秒/ });
    expect(marks.length).toBeGreaterThanOrEqual(2);
    for (const mark of marks) {
      expect(mark).toHaveAttribute("title", "seq 202→203 之间 无采样 5 分 27 秒");
    }
  });
});
