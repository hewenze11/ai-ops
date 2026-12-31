import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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

import { ApprovalCardView, type ApprovalCard } from "@/components/InboxCards";
import { RunDetail } from "@/components/RunDetail";
import type { RunPreview, RunStep, RunTaskDetail } from "@/lib/service";

type InboxStep = ApprovalCard["steps"][number];

const PAYLOAD = "a".repeat(64);
const RESULT = "b".repeat(64);

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mockFetch() {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (method === "POST" && String(url).endsWith("/approve"))
        return respond({ state: "queued" });
      return respond({ detail: `unmocked ${method} ${url}` }, 404);
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const verifiedStep = (over: Partial<RunStep> = {}): RunStep => ({
  action: "file.patch",
  program: "__verified_patch_v1__",
  args: ["/bin/verify-patch"],
  params: { path: "/etc/nginx/nginx.conf" },
  ...over,
});

const ordinaryStep = (): RunStep => ({
  action: "file.patch",
  program: "/usr/bin/patch",
  args: ["--batch", "/etc/nginx/nginx.conf"],
  params: { path: "/etc/nginx/nginx.conf" },
});

const preview = (over: Partial<RunPreview> = {}): RunPreview => ({
  step_index: 1,
  path: "/etc/nginx/nginx.conf",
  base_sha256: "c".repeat(64),
  result_sha256: RESULT,
  diff: "@@ -1 +1 @@\n-worker_processes 1;\n+worker_processes auto;\n",
  added: 1,
  removed: 1,
  file_mode: "0644",
  file_size: 1024,
  truncated: false,
  ...over,
});

const task = (over: Partial<RunTaskDetail> = {}): RunTaskDetail => ({
  id: "task-v1",
  role_id: "sre",
  asset_id: "web-01",
  state: "awaiting_approval",
  payload: {
    asset_id: "web-01",
    run_as: "root",
    reason: "按校验补丁调整 nginx",
    preview: true,
    approval: { payload_sha256: PAYLOAD },
    steps: [verifiedStep()],
  },
  result: null,
  previewed: true,
  turn_id: "turn-1",
  created_at: 1765000000,
  updated_at: 1765000100,
  previews: [preview()],
  ...over,
});

const inboxCard = (over: Partial<ApprovalCard> = {}): ApprovalCard => ({
  kind: "approval",
  task_id: "task-inbox",
  turn_id: "turn-1",
  asset_id: "web-01",
  asset_name: "web-01",
  role_id: "sre",
  role_name: "SRE",
  run_as: "root",
  mode: "confirm",
  steps: [verifiedStep() as InboxStep],
  payload_sha256: PAYLOAD,
  previews: [preview()],
  reason: "",
  prompt: null,
  caller: null,
  created_at: 1765000000,
  ...over,
});

const approvePosts = () => calls.filter((call) => call.method === "POST");

describe("run detail verified patch approval", () => {
  it("submits the exact payload and result hashes for a verified patch", async () => {
    mockFetch();
    render(<RunDetail task={task()} reload={() => {}} />);

    const approve = screen.getByRole("button", { name: /批准执行/ });
    expect(approve).toBeEnabled();
    expect(screen.getByText(PAYLOAD)).toBeInTheDocument();
    expect(screen.getByText(RESULT)).toBeInTheDocument();

    fireEvent.click(approve);
    fireEvent.click(await screen.findByRole("button", { name: "确认批准并执行" }));

    await waitFor(() => expect(approvePosts()).toHaveLength(1));
    expect(approvePosts()[0]).toMatchObject({
      url: "/api/v1/tasks/task-v1/approve",
      body: { payload_sha256: PAYLOAD, result_sha256: RESULT },
    });
  });

  it("keeps the remark in the verified approval body when the operator writes one", async () => {
    mockFetch();
    render(<RunDetail task={task()} reload={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: /批准执行/ }));
    fireEvent.change(await screen.findByLabelText(/备注（可选）/), {
      target: { value: "  已逐行核对 diff  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "确认批准并执行" }));

    await waitFor(() => expect(approvePosts()).toHaveLength(1));
    expect(approvePosts()[0]?.body).toEqual({
      reason: "已逐行核对 diff",
      payload_sha256: PAYLOAD,
      result_sha256: RESULT,
    });
  });

  it("fails closed and disables approve when the preview is truncated", () => {
    mockFetch();
    render(
      <RunDetail task={task({ previews: [preview({ truncated: true })] })} reload={() => {}} />,
    );

    expect(screen.getByRole("button", { name: /批准执行/ })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(/预览已被截断/);
    expect(screen.getByRole("button", { name: /^驳回$/ })).toBeEnabled();
    expect(approvePosts()).toHaveLength(0);
  });

  it("fails closed and disables approve when payload.approval.payload_sha256 is missing or shortened", () => {
    for (const approval of [undefined, {}, { payload_sha256: PAYLOAD.slice(0, 12) }]) {
      cleanup();
      mockFetch();
      render(
        <RunDetail
          task={task({
            payload: {
              ...task().payload,
              approval,
            } as unknown as RunTaskDetail["payload"],
          })}
          reload={() => {}}
        />,
      );
      expect(screen.getByRole("button", { name: /批准执行/ })).toBeDisabled();
      expect(approvePosts()).toHaveLength(0);
    }
  });

  it("fails closed when result_sha256 is missing or the preview is absent", () => {
    cleanup();
    mockFetch();
    render(
      <RunDetail
        task={task({ previews: [preview({ result_sha256: RESULT.slice(0, 10) })] })}
        reload={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: /批准执行/ })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(/result_sha256/);

    cleanup();
    render(<RunDetail task={task({ previews: [] })} reload={() => {}} />);
    expect(screen.getByRole("button", { name: /批准执行/ })).toBeDisabled();
    expect(approvePosts()).toHaveLength(0);
  });

  it("keeps ordinary approvals working with the unchanged empty body", async () => {
    mockFetch();
    render(
      <RunDetail
        task={task({
          payload: {
            asset_id: "web-01",
            run_as: "root",
            preview: true,
            approval: { payload_sha256: PAYLOAD },
            steps: [ordinaryStep()],
          },
        })}
        reload={() => {}}
      />,
    );

    const approve = screen.getByRole("button", { name: /批准执行/ });
    expect(approve).toBeEnabled();
    fireEvent.click(approve);
    fireEvent.click(await screen.findByRole("button", { name: "确认批准并执行" }));

    await waitFor(() => expect(approvePosts()).toHaveLength(1));
    expect(approvePosts()[0]?.body).toEqual({});
  });
});

describe("inbox approval card verified patch approval", () => {
  it("submits the exact payload and result hashes from the inbox card", async () => {
    mockFetch();
    const done = vi.fn();
    render(<ApprovalCardView card={inboxCard()} onDone={done} />);

    const approve = screen.getByRole("button", { name: /批准执行/ });
    expect(approve).toBeEnabled();
    expect(screen.getByText(PAYLOAD)).toBeInTheDocument();
    expect(screen.getByText(RESULT)).toBeInTheDocument();

    fireEvent.click(approve);
    await waitFor(() => expect(approvePosts()).toHaveLength(1));
    expect(approvePosts()[0]).toMatchObject({
      url: "/api/v1/tasks/task-inbox/approve",
      body: { payload_sha256: PAYLOAD, result_sha256: RESULT },
    });
    expect(done).toHaveBeenCalled();
  });

  it("fails closed when the inbox card omits the preview or marks it truncated", () => {
    const cases: Partial<ApprovalCard>[] = [
      { previews: undefined },
      { previews: [] },
      { previews: [preview({ truncated: true })] },
      { previews: [preview({ result_sha256: null })] },
      { payload_sha256: PAYLOAD.slice(0, 8) },
      { payload_sha256: null },
    ];
    for (const over of cases) {
      cleanup();
      mockFetch();
      render(<ApprovalCardView card={inboxCard(over)} onDone={() => {}} />);
      expect(screen.getByRole("button", { name: /批准执行/ })).toBeDisabled();
      expect(screen.getByRole("button", { name: /^拒绝$/ })).toBeEnabled();
      expect(approvePosts()).toHaveLength(0);
    }
  });

  it("keeps ordinary inbox approvals working with the unchanged empty body", async () => {
    mockFetch();
    const done = vi.fn();
    render(
      <ApprovalCardView
        card={inboxCard({
          steps: [ordinaryStep() as InboxStep],
          payload_sha256: null,
          previews: null,
        })}
        onDone={done}
      />,
    );

    const approve = screen.getByRole("button", { name: /批准执行/ });
    expect(approve).toBeEnabled();
    fireEvent.click(approve);
    await waitFor(() => expect(approvePosts()).toHaveLength(1));
    expect(approvePosts()[0]?.body).toEqual({});
    expect(done).toHaveBeenCalled();
  });
});
