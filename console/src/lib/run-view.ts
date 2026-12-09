// Presentation helpers for execution runs.
//
// Everything here is pure so the diff viewer can be reasoned about (and tested)
// without a DOM: the service sends a real unified diff, this module turns it
// into rows with old/new line numbers, folds long unchanged stretches, and maps
// backend error codes to one sentence an operator can act on. No value is
// invented — where the service sent nothing the helper returns null and the UI
// says so.

import type { RunPayload, RunPreview, RunState, RunStep, RunTask } from "./service";

// ---------------------------------------------------------------- states

export type StateTone = "queued" | "active" | "waiting" | "ok" | "bad" | "muted";

type StateInfo = { label: string; tone: StateTone; hint: string };

const STATE_INFO: Record<string, StateInfo> = {
  queued: { label: "待执行", tone: "queued", hint: "任务已入库，等待目标主机领取。" },
  claimed: { label: "已领取", tone: "active", hint: "目标主机已领取任务，正在准备执行。" },
  previewing: { label: "预览中", tone: "active", hint: "主机正在读取真实文件并计算 diff，任务尚未进入审批。" },
  awaiting_approval: { label: "待批准", tone: "waiting", hint: "预览已生成，等待你批准后才会在目标主机上真实执行。" },
  succeeded: { label: "成功", tone: "ok", hint: "任务已在目标主机上执行完成。" },
  failed: { label: "失败", tone: "bad", hint: "任务执行失败，下面是主机返回的结果。" },
  cancelled: { label: "已取消", tone: "muted", hint: "任务已被取消，未在主机上执行。" },
  unknown: { label: "未知", tone: "muted", hint: "服务没有给出可识别的状态。" },
};

export function stateInfo(state: string | null | undefined): StateInfo {
  if (!state) return { label: "未知", tone: "muted", hint: "服务未提供状态。" };
  return STATE_INFO[state] ?? { label: state, tone: "muted", hint: "服务返回了控制台尚不认识的状态。" };
}

export const stateToneClass: Record<StateTone, { dot: string; text: string }> = {
  queued: { dot: "bg-muted-foreground", text: "text-muted-foreground" },
  active: { dot: "bg-primary animate-pulse", text: "text-primary" },
  waiting: { dot: "bg-warning", text: "text-warning" },
  ok: { dot: "bg-success", text: "text-success" },
  bad: { dot: "bg-destructive", text: "text-destructive" },
  muted: { dot: "bg-border", text: "text-muted-foreground" },
};

/** States after which the run will not change on its own. */
export function isTerminal(state: string | null | undefined): boolean {
  return state === "succeeded" || state === "failed" || state === "cancelled";
}

export function stateFilterLabel(state: RunState | "all"): string {
  return state === "all" ? "全部" : stateInfo(state).label;
}

/** Sums per-file counts, but only when the service actually sent numbers. */
export function sumCounts(previews: RunPreview[]): { added: number; removed: number } | null {
  const known = previews.filter((item) => typeof item.added === "number" || typeof item.removed === "number");
  if (known.length === 0) return null;
  return {
    added: known.reduce((sum, item) => sum + (item.added ?? 0), 0),
    removed: known.reduce((sum, item) => sum + (item.removed ?? 0), 0),
  };
}

// ---------------------------------------------------------------- error codes

export type ErrorExplanation = { message: string; code: string };

/**
 * Backend error codes carry the useful detail; the raw code stays visible in
 * small print so it can be grepped in the service log. Unknown codes are not
 * translated into a guess — they say plainly that the code is unknown.
 */
export function explainError(code: string | null | undefined): ErrorExplanation | null {
  if (!code) return null;
  const raw = String(code);
  const [base, suffix] = raw.split(":", 2);

  switch (base) {
    case "PATCH_BASE_MISMATCH":
      return {
        message: "目标文件在预览之后又被改过，补丁基线已经失效。需要重新预览，不要直接批准。",
        code: raw,
      };
    case "PATCH_CONTEXT_NOT_FOUND":
      return {
        message: suffix
          ? `补丁在第 ${suffix} 行附近找不到要替换的原文，文件可能已被改动或格式不同。`
          : "补丁找不到要替换的原文，文件可能已被改动或格式不同。",
        code: raw,
      };
    case "PREVIEW_INVALID":
      return {
        message: "预览结果无效（diff 无法安全应用到真实文件），不能据此批准。",
        code: raw,
      };
    case "PREVIEW_TRUNCATED":
      return {
        message: "预览内容超过服务上限被截断，审批前应以主机上的实际文件为准。",
        code: raw,
      };
    case "STEP_FAILED":
      return { message: "变更集里的某一步执行失败，后面的步骤没有继续。", code: raw };
    case "APPROVAL_EXPIRED":
      return { message: "这条审批已经过期，需要重新生成任务和预览。", code: raw };
    case "NO_SUCH_FILE":
      return { message: "目标文件不存在，任务没有对主机做任何改动。", code: raw };
    case "PERMISSION_DENIED":
      return { message: "执行账号没有权限修改目标文件。", code: raw };
    default:
      return { message: "执行失败，服务返回了上面错误码，控制台没有它的解释。", code: raw };
  }
}

// ---------------------------------------------------------------- diff parsing

export type DiffRowKind = "context" | "add" | "del" | "hunk" | "meta";

export type DiffRow = {
  kind: DiffRowKind;
  /** Line number in the base file; null for hunk headers and file metadata. */
  oldNo: number | null;
  /** Line number in the result file; null for hunk headers and file metadata. */
  newNo: number | null;
  text: string;
};

export type DiffItem =
  | { id: string; type: "row"; row: DiffRow }
  | { id: string; type: "fold"; count: number; rows: DiffRow[] };

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const FILE_META = /^(diff --git |index |--- |\+\+\+ |new file mode |deleted file mode |old mode |new mode |similarity index |rename )/;

/**
 * Splits a unified diff into rows. Handles the shapes the service actually
 * emits (git-style headers plus `@@` hunks) and degrades gracefully: anything
 * unrecognised becomes a `meta` row instead of being dropped or reinterpreted.
 */
export function parseDiff(source: string): DiffRow[] {
  const rows: DiffRow[] = [];
  if (!source) return rows;

  const lines = source.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;

  for (const line of lines) {
    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      rows.push({ kind: "hunk", oldNo: null, newNo: null, text: line });
      continue;
    }

    if (line.startsWith("diff --git ")) inHunk = false;

    if (!inHunk && FILE_META.test(line)) {
      rows.push({ kind: "meta", oldNo: null, newNo: null, text: line });
      continue;
    }

    if (line.startsWith("\\")) {
      rows.push({ kind: "meta", oldNo: null, newNo: null, text: line });
      continue;
    }

    if (line.startsWith("+")) {
      rows.push({ kind: "add", oldNo: null, newNo, text: line.slice(1) });
      newNo += 1;
      continue;
    }

    if (line.startsWith("-")) {
      rows.push({ kind: "del", oldNo, newNo: null, text: line.slice(1) });
      oldNo += 1;
      continue;
    }

    if (line.startsWith(" ")) {
      rows.push({ kind: "context", oldNo, newNo, text: line.slice(1) });
      oldNo += 1;
      newNo += 1;
      continue;
    }

    if (line === "") {
      // Some diffs lose the leading space on blank context lines.
      rows.push({ kind: "context", oldNo, newNo, text: "" });
      oldNo += 1;
      newNo += 1;
      continue;
    }

    rows.push({ kind: "meta", oldNo: null, newNo: null, text: line });
  }

  return rows;
}

/**
 * Folds long runs of unchanged lines. A run longer than `threshold` keeps
 * `keep` lines at each edge (so the reader sees the boundaries of the change)
 * and hides the middle behind an "展开 N 行" control.
 */
export function foldDiff(rows: DiffRow[], options: { keep?: number; threshold?: number } = {}): DiffItem[] {
  const keep = options.keep ?? 2;
  const threshold = options.threshold ?? 6;
  const items: DiffItem[] = [];
  let index = 0;
  let id = 0;

  while (index < rows.length) {
    const row = rows[index];
    if (!row) break;

    if (row.kind !== "context") {
      items.push({ id: `r${id++}`, type: "row", row });
      index += 1;
      continue;
    }

    let end = index;
    while (end < rows.length && rows[end]?.kind === "context") end += 1;
    const run = rows.slice(index, end);

    if (run.length <= threshold) {
      for (const entry of run) items.push({ id: `r${id++}`, type: "row", row: entry });
    } else {
      const head = run.slice(0, keep);
      const tail = run.slice(run.length - keep);
      const hidden = run.slice(keep, run.length - keep);
      for (const entry of head) items.push({ id: `r${id++}`, type: "row", row: entry });
      items.push({ id: `f${id++}`, type: "fold", count: hidden.length, rows: hidden });
      for (const entry of tail) items.push({ id: `r${id++}`, type: "row", row: entry });
    }

    index = end;
  }

  return items;
}

/** Counts taken from the diff itself, used only when the service sent none. */
export function countChanges(rows: DiffRow[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.kind === "add") added += 1;
    else if (row.kind === "del") removed += 1;
  }
  return { added, removed };
}

export function previewCounts(preview: RunPreview, rows: DiffRow[]): { added: number; removed: number } {
  if (typeof preview.added === "number" || typeof preview.removed === "number") {
    return { added: preview.added ?? 0, removed: preview.removed ?? 0 };
  }
  return countChanges(rows);
}

// ---------------------------------------------------------------- formatting

export function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

export function shortSha(sha: string | null | undefined): string | null {
  if (!sha) return null;
  return sha.slice(0, 8);
}

export function formatBytes(size: number | null | undefined): string | null {
  if (size === null || size === undefined || Number.isNaN(size)) return null;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10240 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/** Service timestamps are epoch seconds; accept ms too so a change of unit cannot render 1970. */
export function toMillis(value: number | null | undefined): number | null {
  if (value === null || value === undefined || Number.isNaN(value)) return null;
  return value > 1e11 ? value : value * 1000;
}

export function absoluteTime(value: number | null | undefined): string {
  const ms = toMillis(value);
  if (ms === null) return "服务未提供";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "服务未提供";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function sinceText(value: number | null | undefined, now = Date.now()): string {
  const ms = toMillis(value);
  if (ms === null) return "—";
  const seconds = Math.floor((now - ms) / 1000);
  if (seconds < 0) return "刚刚";
  if (seconds < 5) return "刚刚";
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  if (seconds < 86400 * 30) return `${Math.floor(seconds / 86400)} 天前`;
  return absoluteTime(value).slice(0, 10);
}

// ---------------------------------------------------------------- change set

export type StepParam = { key: string; value: string };

const PARAM_PRIORITY = ["path", "unit", "service", "user", "group", "mode", "command", "content", "target"];

function paramText(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Flattens one step for display. Parameters are listed in a stable order so two
 * runs of the same action line up visually; unknown keys follow alphabetically
 * rather than being hidden.
 */
export function stepParams(step: RunStep | null | undefined): StepParam[] {
  const params = step?.params;
  if (!params || typeof params !== "object") return [];
  const keys = Object.keys(params).sort((a, b) => {
    const ai = PARAM_PRIORITY.indexOf(a);
    const bi = PARAM_PRIORITY.indexOf(b);
    if (ai !== -1 || bi !== -1) {
      const va = ai === -1 ? PARAM_PRIORITY.length : ai;
      const vb = bi === -1 ? PARAM_PRIORITY.length : bi;
      if (va !== vb) return va - vb;
    }
    return a.localeCompare(b);
  });
  return keys.map((key) => ({ key, value: paramText(params[key]) }));
}

export function stepsOf(payload: RunPayload | null | undefined): RunStep[] {
  const steps = payload?.steps;
  return Array.isArray(steps) ? steps : [];
}

/** Steps that change a file — the ones a preview can back. */
export function stepTouchesFile(step: RunStep): boolean {
  const params = step.params;
  return Boolean(params && typeof params === "object" && typeof params["path"] === "string" && params["path"]);
}

// ---------------------------------------------------------------- misc

export function runAssetId(task: RunTask): string {
  return task.asset_id || task.payload?.asset_id || "";
}

/** Cross-page signal: the list reloads when a run has been decided elsewhere. */
type Listener = () => void;
const runListeners = new Set<Listener>();

export function onRunsChanged(listener: Listener): () => void {
  runListeners.add(listener);
  return () => {
    runListeners.delete(listener);
  };
}

export function emitRunsChanged(): void {
  for (const listener of runListeners) listener();
}

/** Clipboard with a fallback for non-secure origins (plain http on a LAN host). */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the textarea path
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "true");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function downloadText(filename: string, text: string): void {
  const blob = new Blob([text], { type: "text/x-patch;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  // Let the browser start the download before the URL is revoked.
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
