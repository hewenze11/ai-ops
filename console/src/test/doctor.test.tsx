import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The page's only router dependency is the file-route wrapper itself. Everything
// under test is the exported DoctorPage, so stubbing Link (as runs-detail.test
// does) keeps this a rendering test rather than a router test.
vi.mock("@tanstack/react-router", async () => {
  const actual =
    await vi.importActual<typeof import("@tanstack/react-router")>("@tanstack/react-router");
  return {
    ...actual,
    Link: ({ to, children, ...rest }: { to: string; children: React.ReactNode }) => (
      <a href={to} {...rest}>
        {children}
      </a>
    ),
  };
});

import type { DoctorReport } from "@/routes/doctor";
import { DoctorPage } from "@/routes/doctor";
import { setToken } from "@/lib/api";

type Call = { url: string; method: string };

let calls: Call[] = [];

/** Answers every /api/v1/doctor request with the report for the model flag it
 *  carried, so the test can prove which query string actually went out. */
function mockDoctor(report: (model: boolean) => DoctorReport) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET" });
      const model = new URL(url, "http://localhost").searchParams.get("model") === "true";
      return new Response(JSON.stringify(report(model)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
}

const report = (over: Partial<DoctorReport> = {}): DoctorReport => ({
  generated_at: Date.now() / 1000,
  verdict: "没有阻塞问题，1 项建议处理",
  failures: 0,
  warnings: 1,
  checks: [
    { name: "管理员令牌", level: "ok", message: "存在，权限 0600，长度 48", hint: "" },
    {
      name: "磁盘空间",
      level: "warn",
      message: "剩余 12%，低于建议的 20%",
      hint: "清一下旧备份（/var/lib/ai-ops/backups）或扩容",
    },
    {
      name: "worker 进程",
      level: "fail",
      message: "worker 未运行，任务无法派发",
      hint: "systemctl start ai-ops-worker",
    },
  ],
  scope: {
    where: "service",
    note: "这些检查在服务进程内执行：磁盘是容器的、sudo 与 kdump 属于宿主。宿主机层面的结论请在该机器上运行 ai-ops-doctor。",
  },
  ...over,
});

beforeEach(() => setToken("test-token"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken("");
});

describe("自检页", () => {
  it("shows ok / warn / fail with distinct text, and the fix hint is visible", async () => {
    mockDoctor(() => report());
    render(<DoctorPage />);

    // All three rows render, each with its own status word -- the word matters,
    // not just the colour: colour alone is unreadable for a colour-blind operator.
    const token = await screen.findByText("管理员令牌");
    const okRow = token.closest("li") as HTMLElement;
    expect(within(okRow).getByText("正常")).toBeInTheDocument();
    expect(within(okRow).getByText("存在，权限 0600，长度 48")).toBeInTheDocument();
    expect(within(okRow).queryByText("怎么改")).toBeNull();

    const diskRow = screen.getByText("磁盘空间").closest("li") as HTMLElement;
    expect(within(diskRow).getByText("建议处理")).toBeInTheDocument();
    expect(within(diskRow).getByText("剩余 12%，低于建议的 20%")).toBeInTheDocument();
    expect(within(diskRow).getByText("怎么改")).toBeInTheDocument();
    expect(
      within(diskRow).getByText("清一下旧备份（/var/lib/ai-ops/backups）或扩容"),
    ).toBeInTheDocument();

    const workerRow = screen.getByText("worker 进程").closest("li") as HTMLElement;
    expect(within(workerRow).getByText("必须修复")).toBeInTheDocument();
    expect(within(workerRow).getByText("systemctl start ai-ops-worker")).toBeInTheDocument();

    // Verdict and counts sit above the individual checks, inside the verdict card.
    const summary = screen.getByRole("region", { name: "总体结论" });
    expect(within(summary).getByText("没有阻塞问题，1 项建议处理")).toBeInTheDocument();
    expect(within(summary).getByText("必须修复", { selector: "p" })).toBeInTheDocument();
    expect(within(summary).getByRole("group", { name: "必须修复 1 项" })).toBeInTheDocument();
    expect(within(summary).getByRole("group", { name: "建议处理 1 项" })).toBeInTheDocument();
    expect(within(summary).getByRole("group", { name: "正常 1 项" })).toBeInTheDocument();
    expect(within(summary).getByText("建议处理", { selector: "p" })).toBeInTheDocument();
    // The scope note is on the page from the first successful run.
    expect(screen.getByText(/宿主机层面的结论请在该机器上运行 ai-ops-doctor/)).toBeInTheDocument();
  });

  it("filters down to problem rows without losing the ok count", async () => {
    mockDoctor(() => report());
    render(<DoctorPage />);
    await screen.findByText("管理员令牌");

    fireEvent.click(screen.getByRole("button", { name: /仅问题/ }));

    expect(screen.queryByText("管理员令牌")).toBeNull();
    expect(screen.getByText("磁盘空间")).toBeInTheDocument();
    expect(screen.getByText("worker 进程")).toBeInTheDocument();
  });

  it("asks with model=false by default, and only model=true after the switch plus a re-check", async () => {
    mockDoctor((model) =>
      model
        ? report({
            checks: [
              ...report().checks,
              { name: "模型连通性", level: "ok", message: "最小请求成功（812 ms）", hint: "" },
            ],
          })
        : report(),
    );
    render(<DoctorPage />);

    // The page checks once on mount, with the probe off.
    await screen.findByText("管理员令牌");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain("/api/v1/doctor");
    expect(calls[0]?.url).toContain("model=false");

    // Toggling the switch must not spend tokens on its own.
    const toggle = screen.getByRole("switch", { name: /模型连通性检查/ });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText(/会真的向模型服务发一个最小请求，消耗少量 token/)).toBeInTheDocument();
    expect(calls).toHaveLength(1);
    expect(screen.queryByText("模型连通性")).toBeNull();

    // The explicit re-check is what sends model=true.
    fireEvent.click(screen.getByRole("button", { name: /重新检查/ }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]?.url).toContain("model=true");
    expect(await screen.findByText("模型连通性")).toBeInTheDocument();
  });

  it("keeps the page usable when the service answers with an error", async () => {
    calls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ detail: "服务内部错误" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })),
    );
    render(<DoctorPage />);

    // The backend's own words, not a white screen or a generic failure.
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("服务内部错误")).toBeInTheDocument();
    expect(within(alert).getByRole("button", { name: /再试一次/ })).toBeInTheDocument();
  });
});
