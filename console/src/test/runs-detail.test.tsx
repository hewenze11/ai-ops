import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The page's only router dependency is the "back to list" link. Stubbing it
// keeps this a rendering test of the real detail component, not of the router.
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

import { RunDetail } from "@/components/RunDetail";
import type { RunTaskDetail } from "@/lib/service";

afterEach(() => cleanup());

const DIFF = [
  "diff --git a/etc/nginx/nginx.conf b/etc/nginx/nginx.conf",
  "index 1111111..2222222 100644",
  "--- a/etc/nginx/nginx.conf",
  "+++ b/etc/nginx/nginx.conf",
  "@@ -1,7 +1,8 @@",
  " user  nginx;",
  " worker_processes auto;",
  " pid /run/nginx.pid;",
  "",
  "+# managed by ai-ops",
  "-worker_rlimit_nofile 4096;",
  "+worker_rlimit_nofile 65535;",
  " include /etc/nginx/modules-enabled/*.conf;",
  "",
  " events {",
].join("\n");

const base = (over: Partial<RunTaskDetail> = {}): RunTaskDetail => ({
  id: "task-9f2a1c",
  role_id: "sre",
  asset_id: "web-01",
  state: "awaiting_approval",
  payload: {
    asset_id: "web-01",
    run_as: "root",
    reason: "把 worker_rlimit_nofile 调到 65535",
    preview: true,
    steps: [
      { action: "file.patch", params: { path: "/etc/nginx/nginx.conf" } },
      { action: "service.restart", params: { unit: "nginx" } },
    ],
  },
  result: null,
  previewed: true,
  turn_id: "turn-1",
  created_at: 1765000000,
  updated_at: 1765000100,
  previews: [
    {
      step_index: 0,
      path: "/etc/nginx/nginx.conf",
      base_sha256: "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      result_sha256: "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      diff: DIFF,
      added: 2,
      removed: 1,
      file_mode: "0644",
      file_size: 2048,
      truncated: false,
    },
    {
      step_index: 1,
      path: "/etc/nginx/conf.d/upstream.conf",
      base_sha256: null,
      result_sha256: null,
      diff: "@@ -1,2 +1,2 @@\n-old upstream\n+new upstream\n context\n",
      added: 1,
      removed: 1,
      file_mode: null,
      file_size: null,
      truncated: true,
    },
  ],
  ...over,
});

describe("run detail", () => {
  it("shows the change set, the diff with its stats and the truncation warning", () => {
    render(<RunDetail task={base()} reload={() => {}} />);

    // Change set: every step is visible with its key parameter.
    expect(screen.getByText("file.patch")).toBeInTheDocument();
    expect(screen.getByText("service.restart")).toBeInTheDocument();
    expect(screen.getAllByText("/etc/nginx/nginx.conf").length).toBeGreaterThan(0);
    expect(screen.getByText("nginx")).toBeInTheDocument();

    // Every previewed file gets a card named after its path.
    expect(
      screen.getByRole("region", { name: "文件差异 /etc/nginx/nginx.conf" }),
    ).toBeInTheDocument();
    const second = screen.getByRole("region", { name: "文件差异 /etc/nginx/conf.d/upstream.conf" });
    expect(second).toBeInTheDocument();

    // Service-provided +/− counts survive verbatim.
    const first = screen.getByRole("region", { name: "文件差异 /etc/nginx/nginx.conf" });
    expect(within(first).getByText("+2")).toBeInTheDocument();
    expect(within(first).getByText("−1")).toBeInTheDocument();
    // Short base sha (first 8 chars) plus the file metadata.
    expect(within(first).getByText("1111111a")).toBeInTheDocument();
    expect(within(first).getByText("0644")).toBeInTheDocument();
    expect(within(first).getByText("2.0 KB")).toBeInTheDocument();

    // Only the truncated sample warns; the intact one must not claim truncation.
    expect(within(second).getByText(/diff 已截断，实际改动更大/)).toBeInTheDocument();
    expect(within(first).queryByText(/diff 已截断/)).toBeNull();

    // Rendered diff lines keep their content and the added line is present.
    expect(within(first).getByText("worker_rlimit_nofile 65535;")).toBeInTheDocument();
    expect(within(first).getByText("worker_rlimit_nofile 4096;")).toBeInTheDocument();
  });

  it("offers approve/reject only while awaiting approval", () => {
    const { unmount } = render(<RunDetail task={base()} reload={() => {}} />);
    expect(screen.getByRole("button", { name: /批准执行/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^驳回$/ })).toBeInTheDocument();
    unmount();

    for (const state of ["previewing", "succeeded", "failed", "queued"] as const) {
      cleanup();
      render(<RunDetail task={base({ state })} reload={() => {}} />);
      expect(screen.queryByRole("button", { name: /批准执行/ })).toBeNull();
    }
  });

  it("says the task is still computing when previewing, and shows the result when done", () => {
    const { unmount } = render(
      <RunDetail task={base({ state: "previewing", result: null })} reload={() => {}} />,
    );
    // Banner copy and the state hint both say it; at least one must be present.
    expect(screen.getAllByText(/任务尚未进入审批/).length).toBeGreaterThan(0);
    unmount();

    cleanup();
    render(
      <RunDetail
        task={base({
          state: "failed",
          result: {
            status: "failed",
            exit_code: 3,
            stdout: "patching nginx.conf\n",
            stderr: "context mismatch\n",
            error_code: "PATCH_CONTEXT_NOT_FOUND:42",
            change_report: [
              { step: 1, action: "file.patch", status: "failed", exit_code: 3, output: "no match" },
            ],
          },
        })}
        reload={() => {}}
      />,
    );
    // The backend code becomes a sentence, with the original code kept small.
    // It appears both in the failure banner and in the result panel.
    expect(screen.getAllByText(/补丁在第 42 行附近找不到要替换的原文/).length).toBeGreaterThan(0);
    expect(screen.getAllByText("PATCH_CONTEXT_NOT_FOUND:42").length).toBeGreaterThan(0);
    expect(screen.getByText("patching nginx.conf", { exact: false })).toBeInTheDocument();
  });

  it("folds a 73KB-shaped params blob instead of unrolling it into the page", () => {
    const edits = Array.from({ length: 400 }, (_, index) => ({
      path: `/etc/nginx/conf.d/site-${index}.conf`,
      old: `worker_processes ${index};`,
      new: `worker_processes auto; # ${index}`,
    }));
    render(
      <RunDetail
        task={base({
          payload: {
            asset_id: "web-01",
            steps: [{ action: "file.patch", params: { path: "/etc/nginx/nginx.conf", edits } }],
          },
        })}
        reload={() => {}}
      />,
    );

    // Collapsed: the summary carries the size, the payload is not in the DOM,
    // and the step's own path param still reads inline.
    expect(screen.getAllByText("/etc/nginx/nginx.conf").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /展开 第 1 步入参/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(document.body.textContent ?? "").not.toContain("site-399.conf");

    fireEvent.click(screen.getByRole("button", { name: /展开 第 1 步入参/ }));
    expect(document.querySelector("pre")).toHaveClass("max-h-[60vh]");
    expect(screen.getByText(/site-399\.conf/)).toBeInTheDocument();
  });

  it("never invents values the service did not send", () => {
    render(
      <RunDetail
        task={base({
          state: "succeeded",
          payload: { asset_id: "web-01", steps: [{ action: "file.patch" }] },
          previews: [],
        })}
        reload={() => {}}
      />,
    );
    expect(screen.getAllByText("服务未提供").length).toBeGreaterThan(0);
    expect(screen.getByText(/服务没有返回文件预览/)).toBeInTheDocument();
  });
});
