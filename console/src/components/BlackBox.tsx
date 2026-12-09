// "What was this machine doing right before it went dark?"
//
// The agent spools a sample every 15s. The control plane hands the tail back
// keyed by the agent's own sequence number, so the console can draw the record
// as it actually arrived: a missing seq is a hole, and a hole is drawn as a
// hole. Nothing here interpolates across one, and nothing here says the machine
// is fine — an empty spool reads "no record", which is not the same thing.
//
// Two clocks are involved and they are kept apart: `at` is the machine's own
// clock (used for every plotted point and every event time), `received_at` is
// the control plane's clock (used only to state how late a back-fill arrived).
//
// And two failure modes are kept apart, because they are not the same question:
// a missing seq is *lost data* (drawn as grey 45° stripes, line broken), while a
// jump in `at` with seqs still adjacent is *silence* (drawn as blue horizontal
// stripes). A killed agent produced 5m27s of silence between seq 202 and 203 with
// no seq missing at all — the old panel said "无断档" and drew it 15s wide.

import { ChevronDown, ChevronRight, TriangleAlert } from "lucide-react";
import { useMemo, useState, type CSSProperties } from "react";

import { Notice, Resource } from "@/components/Resource";
import { timeHoles, type TimeHole } from "@/lib/blackbox-time";
import {
  readAssetBlackbox,
  relativeTime,
  type BlackBoxEvent,
  type BlackBoxSample,
  type BlackBoxView,
} from "@/lib/service";
import { useNow, useService } from "@/lib/use-service";

/** Missing-seq stripes. Drawn as CSS, not an SVG pattern: the chart is scaled
 *  non-uniformly, which would shear any pattern defined in its user space. */
const GAP_STRIPES: CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(45deg, color-mix(in oklab, var(--color-muted-foreground) 40%, transparent) 0 2px, transparent 2px 6px)",
};

const CHART_W = 1000;
const CHART_H = 160;

// ---------------------------------------------------------------- small parts

/** Machine-clock stamp with seconds: a black box is read in seconds. */
function stamp(value: number | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value * 1000);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function duration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  const restSeconds = total % 60;
  if (minutes < 60) return restSeconds ? `${minutes} 分 ${restSeconds} 秒` : `${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) return restMinutes ? `${hours} 小时 ${restMinutes} 分` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  return `${days} 天 ${hours % 24} 小时`;
}

/** `"root:build"` -> `root 执行 build`; `"idle"` -> `空闲`. Unknown values are
 *  shown as sent rather than folded into "空闲". */
function activityLabel(activity: string): string {
  if (!activity) return "服务未提供";
  if (activity === "idle") return "空闲";
  const parts = activity.split(":");
  const account = parts[0] ?? activity;
  const task = parts.slice(1).join(":");
  return task ? `${account} 执行 ${task}` : activity;
}

function isBusy(activity: string): boolean {
  return Boolean(activity) && activity !== "idle";
}

function kindLabel(kind: string): string {
  if (kind === "agent_killed") return "agent 被结束（机器仍在线）";
  if (kind === "host_restarted") return "整机重启";
  return kind || "未知事件";
}

/** Short form for the stat row, where the parenthetical would wrap the card. */
function kindShort(kind: string): string {
  if (kind === "agent_killed") return "agent 被结束";
  if (kind === "host_restarted") return "整机重启";
  return kind || "未知事件";
}

function kindTone(kind: string): string {
  if (kind === "host_restarted") return "text-warning";
  return "text-destructive";
}

const pct = (value: number) => `${Number.isFinite(value) ? value.toFixed(1) : "—"}%`;

function Stat({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: string;
  sub?: string | undefined;
  tone?: "warn" | "bad" | "ok" | undefined;
}) {
  const color =
    tone === "bad" ? "text-destructive" : tone === "warn" ? "text-warning" : tone === "ok" ? "text-success" : "text-foreground";
  return (
    <div className="min-w-0 rounded border bg-background/40 px-3 py-2">
      <dt className="text-[10px] uppercase tracking-[0.12em] text-muted-foreground">{label}</dt>
      <dd className={`mt-0.5 break-words font-mono text-[12.5px] leading-5 ${color}`}>{value}</dd>
      {sub ? <dd className="mt-0.5 break-words text-[11px] leading-4 text-muted-foreground">{sub}</dd> : null}
    </div>
  );
}

// ---------------------------------------------------------------- timeline

type Run = { start: number; end: number; samples: BlackBoxSample[] };

/** Splits samples into runs of consecutive seqs: each run is one unbroken line. */
function splitRuns(samples: BlackBoxSample[]): Run[] {
  const runs: Run[] = [];
  for (const sample of samples) {
    const current = runs[runs.length - 1];
    const previous = current?.samples[current.samples.length - 1];
    if (current && previous && sample.seq === previous.seq + 1) {
      current.samples.push(sample);
      current.end = sample.seq;
    } else {
      runs.push({ start: sample.seq, end: sample.seq, samples: [sample] });
    }
  }
  return runs;
}

/**
 * Inclusive seq ranges that never arrived, derived from the seqs that did.
 * The window is the spool's own `oldest_seq`..`newest_seq` where the service
 * gives it, so a tail that goes silent after the last sample still shows as a
 * stripe instead of being clipped away at the last received point.
 */
function missingRanges(present: Set<number>, from: number, to: number): [number, number][] {
  const ranges: [number, number][] = [];
  let open: number | null = null;
  for (let seq = from; seq <= to; seq += 1) {
    if (present.has(seq)) {
      if (open !== null) {
        ranges.push([open, seq - 1]);
        open = null;
      }
    } else if (open === null) {
      open = seq;
    }
  }
  if (open !== null) ranges.push([open, to]);
  return ranges;
}

type Window = { from: number; to: number };

function sequenceWindow(data: BlackBoxView, samples: BlackBoxSample[]): Window | null {
  const first = samples[0];
  const last = samples[samples.length - 1];
  if (!first || !last) return null;
  const from = Math.min(data.oldest_seq ?? first.seq, first.seq);
  const to = Math.max(data.newest_seq ?? last.seq, last.seq);
  return { from, to };
}

/**
 * The service's own gap list plus the holes the samples themselves show. Both
 * are clipped to the drawn window and merged: drawing only one of them would
 * let the panel contradict the payload it was handed.
 */
function gapRanges(data: BlackBoxView, samples: BlackBoxSample[], window: Window | null): [number, number][] {
  if (!window) return [];
  const present = new Set(samples.map((sample) => sample.seq));
  const all: [number, number][] = [
    ...missingRanges(present, window.from, window.to),
    ...(data.gap_ranges ?? [])
      .map(([from, to]): [number, number] => [Math.max(from, window.from), Math.min(to, window.to)])
      .filter(([from, to]) => from <= to),
  ].sort((a, b) => a[0] - b[0]);

  const merged: [number, number][] = [];
  for (const [from, to] of all) {
    const lastRange = merged[merged.length - 1];
    if (lastRange && from <= lastRange[1] + 1) {
      lastRange[1] = Math.max(lastRange[1], to);
    } else {
      merged.push([from, to]);
    }
  }
  return merged;
}

/** Time-hole marks. Horizontal stripes in blue: deliberately a different
 *  pattern *and* a different hue from the grey 45° stripes that mean "these seq
 *  numbers never arrived", so the two failures cannot be mistaken at a glance. */
const TIME_HOLE_COLOR = "oklch(0.72 0.14 255)";
const TIME_HOLE_STRIPES: CSSProperties = {
  backgroundImage: `repeating-linear-gradient(0deg, ${TIME_HOLE_COLOR} 0 1.5px, transparent 1.5px 6px)`,
  opacity: 0.45,
};

/**
 * One mark per silence. The seq axis is untouched — the mark sits exactly on the
 * boundary the two neighbouring seqs share — and only its *width* grows a little
 * with the log of the duration, so 5m27s is visibly wider than 40s without
 * pretending the x axis is time. Only the longest hole carries a printed
 * duration; the rest keep it in the tooltip/aria-label so the chart stays legible.
 */
export function TimeHoleMarks({
  holes,
  x,
  step,
  withLabel = false,
}: {
  holes: TimeHole[];
  x: (seq: number) => number;
  step: number;
  withLabel?: boolean | undefined;
}) {
  const longest = holes.reduce((max, hole) => Math.max(max, hole.seconds), 0);
  return (
    <>
      {holes.map((hole) => {
        const boundary = Math.min(CHART_W, Math.max(0, x(hole.toSeq) - step / 2));
        const left = (boundary / CHART_W) * 100;
        const width = Math.min(2.6, 0.45 + Math.log10(Math.max(2, hole.seconds)) * 0.8);
        const label = `seq ${hole.fromSeq}→${hole.toSeq} 之间 无采样 ${duration(hole.seconds)}`;
        return (
          <div
            key={`hole-${hole.fromSeq}-${hole.toSeq}`}
            role="img"
            aria-label={label}
            title={label}
            className="absolute inset-y-0"
            style={{ left: `${left}%`, width: `${width}%`, transform: "translateX(-50%)" }}
          >
            <div aria-hidden className="absolute inset-0" style={TIME_HOLE_STRIPES} />
            <div
              aria-hidden
              className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2"
              style={{ backgroundColor: TIME_HOLE_COLOR }}
            />
            {withLabel && hole.seconds === longest ? (
              <span
                aria-hidden
                className="absolute left-1/2 top-0 -translate-x-1/2 whitespace-nowrap rounded-sm border bg-background/90 px-1 py-px font-mono text-[9.5px] leading-4"
                style={{ borderColor: TIME_HOLE_COLOR, color: TIME_HOLE_COLOR }}
              >
                无采样 {duration(hole.seconds)}
              </span>
            ) : null}
          </div>
        );
      })}
    </>
  );
}

/**
 * The one line that keeps the two failures apart. It never says "无断档": that
 * sentence answers "did I lose rows", which is not the same question as "was
 * this machine silent", and conflating them is what hid a 5m27s freeze.
 */
export function TimeGapSummary({ gaps, holes }: { gaps: [number, number][]; holes: TimeHole[] }) {
  const longest = holes.reduce((max, hole) => Math.max(max, hole.seconds), 0);
  return (
    <p className="mt-3 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[11px] leading-5 text-muted-foreground">
      <span className="inline-flex items-baseline gap-1">
        <span className="size-2 shrink-0 translate-y-px rounded-sm border border-border/60" style={GAP_STRIPES} aria-hidden />
        <span>
          丢数据 <span className="font-mono text-foreground/90 tabular-nums">{gaps.length}</span> 段（序号缺失
          {gaps.length > 0 ? `：${gaps.slice(0, 3).map(([from, to]) => `${from}–${to}`).join("、")}${gaps.length > 3 ? " 等" : ""}` : ""}）
        </span>
      </span>
      <span aria-hidden className="text-muted-foreground/40">·</span>
      <span className="inline-flex items-baseline gap-1">
        <span className="size-2 shrink-0 translate-y-px rounded-sm" style={TIME_HOLE_STRIPES} aria-hidden />
        <span>
          沉默 <span className="font-mono text-foreground/90 tabular-nums">{holes.length}</span> 段（序号连续但时间跳跃
          {holes.length > 0 ? `，最长 ${duration(longest)}` : ""}）
        </span>
      </span>
      {holes.length > 0 ? (
        <span className="sr-only">
          时间空洞明细：
          {holes.map((hole) => `seq ${hole.fromSeq} 到 ${hole.toSeq} 之间无采样 ${duration(hole.seconds)}；`).join("")}
        </span>
      ) : null}
    </p>
  );
}

function GapStripes({ ranges, x, step }: { ranges: [number, number][]; x: (seq: number) => number; step: number }) {
  return (
    <>
      {ranges.map(([from, to]) => {
        // Clamped to the drawn box: a hole that runs off either edge would
        // otherwise paint outside the chart.
        const left = Math.max(0, x(from) - step / 2);
        const right = Math.min(CHART_W, x(to) + step / 2);
        if (right <= left) return null;
        return (
          <div
            key={`${from}-${to}`}
            aria-hidden
            className="pointer-events-none absolute inset-y-0 border-x border-border/60"
            style={{ ...GAP_STRIPES, left: `${(left / CHART_W) * 100}%`, width: `${((right - left) / CHART_W) * 100}%` }}
            title={`seq ${from}–${to} 缺失 ${to - from + 1} 条`}
          />
        );
      })}
    </>
  );
}

function Timeline({
  samples,
  events,
  gaps,
  holes,
  window,
}: {
  samples: BlackBoxSample[];
  events: BlackBoxEvent[];
  gaps: [number, number][];
  holes: TimeHole[];
  window: Window;
}) {
  const first = samples[0];
  const newest = samples[samples.length - 1];

  const geometry = useMemo(() => {
    if (!first || !newest) return null;
    const step = CHART_W / Math.max(1, window.to - window.from + 1);
    const x = (seq: number) => (seq - window.from + 0.5) * step;
    const peak = samples.reduce((max, sample) => Math.max(max, sample.load1), 0);
    const loadMax = Math.max(1, Math.ceil(peak));
    const memY = (value: number) => CHART_H * (1 - Math.min(100, Math.max(0, value)) / 100);
    const loadY = (value: number) => CHART_H * (1 - Math.min(loadMax, Math.max(0, value)) / loadMax);
    const runs = splitRuns(samples);
    return {
      step,
      x,
      loadMax,
      memY,
      loadY,
      runs,
    };
  }, [samples, first, newest, window]);

  if (!geometry || !first || !newest) return null;

  const { step, x, loadMax, memY, loadY, runs } = geometry;

  const path = (run: Run, y: (value: number) => number, value: (sample: BlackBoxSample) => number) =>
    run.samples
      .map((sample, index) => `${index === 0 ? "M" : "L"}${x(sample.seq).toFixed(2)},${y(value(sample)).toFixed(2)}`)
      .join(" ");

  const axisLabel = "text-[10px] leading-none tabular-nums text-muted-foreground";

  return (
    <div className="mt-4">
      <div className="flex items-stretch gap-2">
        <div className="flex w-10 flex-col justify-between py-0 text-right" style={{ height: CHART_H }} aria-hidden>
          <span className={axisLabel}>100%</span>
          <span className={axisLabel}>50%</span>
          <span className={axisLabel}>0%</span>
        </div>

        <div className="relative min-w-0 flex-1" style={{ height: CHART_H }}>
          <svg
            viewBox={`0 0 ${CHART_W} ${CHART_H}`}
            preserveAspectRatio="none"
            className="absolute inset-0 h-full w-full overflow-visible"
            role="img"
            aria-label={`按序号的时间线：${samples.length} 条采样，内存占用与 load1；序号缺失 ${gaps.length} 段，时间空洞 ${holes.length} 段`}
          >
            {[0, 0.5, 1].map((fraction) => (
              <line
                key={fraction}
                x1={0}
                x2={CHART_W}
                y1={CHART_H * fraction}
                y2={CHART_H * fraction}
                style={{ stroke: "var(--color-border)" }}
                strokeWidth={1}
                strokeDasharray="3 4"
                vectorEffect="non-scaling-stroke"
              />
            ))}

            {events.map((event) => {
              const left = Math.min(CHART_W, Math.max(0, x(event.seq)));
              return (
                <line
                  key={`e${event.seq}-${event.kind}`}
                  x1={left}
                  x2={left}
                  y1={0}
                  y2={CHART_H}
                  strokeDasharray="2 3"
                  strokeWidth={1.5}
                  vectorEffect="non-scaling-stroke"
                  style={{ stroke: event.kind === "host_restarted" ? "var(--color-warning)" : "var(--color-destructive)" }}
                />
              );
            })}

            {/* Load first, memory on top: a memory spike during a build is the
                story, and it must not be hidden behind the load line. */}
            {runs.map((run) => (
              <path
                key={`load-${run.start}`}
                d={path(run, loadY, (sample) => sample.load1)}
                fill="none"
                strokeWidth={1.5}
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
                style={{ stroke: "var(--color-primary)", opacity: 0.85 }}
              />
            ))}
            {runs.map((run) => (
              <path
                key={`mem-${run.start}`}
                d={path(run, memY, (sample) => sample.mem_used_pct)}
                fill="none"
                strokeWidth={1.5}
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
                style={{ stroke: "var(--color-warning)" }}
              />
            ))}

            {/* A run of one sample draws no line, so it gets a dot instead. */}
            {runs
              .filter((run) => run.samples.length === 1)
              .map((run) => {
                const only = run.samples[0];
                if (!only) return null;
                return (
                  <g key={`dot-${run.start}`}>
                    <circle cx={x(only.seq)} cy={memY(only.mem_used_pct)} r={2.5} vectorEffect="non-scaling-stroke" style={{ fill: "var(--color-warning)" }} />
                    <circle cx={x(only.seq)} cy={loadY(only.load1)} r={2.5} vectorEffect="non-scaling-stroke" style={{ fill: "var(--color-primary)" }} />
                  </g>
                );
              })}
          </svg>

          <GapStripes ranges={gaps} x={x} step={step} />
          <TimeHoleMarks holes={holes} x={x} step={step} withLabel />
        </div>

        <div className="flex w-10 flex-col justify-between py-0" style={{ height: CHART_H }} aria-hidden>
          <span className={axisLabel}>{loadMax}</span>
          <span className={axisLabel}>{(loadMax / 2).toFixed(loadMax % 2 === 0 ? 0 : 1)}</span>
          <span className={axisLabel}>0</span>
        </div>
      </div>

      {/* Activity band: one cell per received sample, so a cell that is absent
          is visible as a stripe rather than silently closed up. */}
      <div className="mt-1.5 flex items-center gap-2">
        <div className="w-10 text-right text-[10px] leading-none text-muted-foreground" aria-hidden>活动</div>
        <div className="relative min-w-0 flex-1">
          <div className="relative h-3 overflow-hidden rounded-sm bg-muted/25" role="img" aria-label="活动带：灰=空闲，绿=执行任务，斜纹=缺失">
            {samples.map((sample) => (
              <div
                key={sample.seq}
                className="absolute inset-y-0"
                style={{
                  left: `${((x(sample.seq) - step / 2) / CHART_W) * 100}%`,
                  width: `${(step / CHART_W) * 100}%`,
                  backgroundColor: isBusy(sample.activity) ? "var(--color-primary)" : "var(--color-muted-foreground)",
                  opacity: isBusy(sample.activity) ? 0.85 : 0.35,
                }}
                title={`seq ${sample.seq} · ${stamp(sample.at)} · ${activityLabel(sample.activity)} · 内存 ${pct(sample.mem_used_pct)} · load1 ${sample.load1}`}
              />
            ))}
          </div>
          <GapStripes ranges={gaps} x={x} step={step} />
          <TimeHoleMarks holes={holes} x={x} step={step} />
        </div>
        <div className="w-10" aria-hidden />
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="h-0.5 w-4 rounded" style={{ backgroundColor: "var(--color-warning)" }} />
          内存 %
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="h-0.5 w-4 rounded" style={{ backgroundColor: "var(--color-primary)" }} />
          load1（0–{loadMax}）
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="size-3 rounded-sm border border-border/60" style={GAP_STRIPES} />
          序号缺失（断线，不插值）
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="h-3 w-3 rounded-sm" style={TIME_HOLE_STRIPES} />
          时间空洞（序号连续但时间跳跃）
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="h-3 w-3 rounded-sm" style={{ backgroundColor: "var(--color-primary)", opacity: 0.85 }} />
          执行任务
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="h-3 w-3 rounded-sm" style={{ backgroundColor: "var(--color-muted-foreground)", opacity: 0.35 }} />
          空闲
        </span>
      </div>

      <div className="mt-1 flex justify-between font-mono text-[10px] text-muted-foreground/80">
        <span>seq {first.seq}</span>
        <span>{stamp(first.at)} → {stamp(newest.at)}</span>
        <span>seq {newest.seq}</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- incidents

/** One crash, whichever shape the service sent it in. */
type Incident = {
  kind: string;
  at: number;
  receivedAt: number;
  detail: BlackBoxEvent["detail"];
  seq: number | null;
  delivered: number | null;
};

/**
 * Merges `events` and `crashes` into one list. The same crash often appears in
 * both (an event with detail plus a bare crash record); a crash record counts as
 * already-told when an event of the same kind sits within a minute of it, so the
 * panel does not report one OOM kill as two incidents.
 */
function incidentsOf(data: BlackBoxView): Incident[] {
  const events: Incident[] = data.events.map((event) => ({
    kind: event.kind,
    at: event.at,
    receivedAt: event.received_at,
    detail: event.detail ?? null,
    seq: event.seq,
    delivered: null,
  }));
  const extra: Incident[] = (data.crashes ?? [])
    .filter((crash) =>
      !events.some((event) => event.kind === crash.kind && Math.abs(event.at - crash.crashed_at) <= 60),
    )
    .map((crash) => ({
      kind: crash.kind,
      at: crash.crashed_at,
      receivedAt: crash.received_at,
      detail: null,
      seq: null,
      delivered: crash.delivered,
    }));
  return [...events, ...extra].sort((a, b) => a.at - b.at);
}
function IncidentItem({ incident }: { incident: Incident }) {
  const [open, setOpen] = useState(false);
  const detail = incident.detail ?? null;
  const kernel = Array.isArray(detail?.kernel_tail) ? detail.kernel_tail.filter((line): line is string => typeof line === "string") : [];
  const lastSample = detail?.last_sample ?? null;
  const bootChanged = detail?.boot_id_changed;

  return (
    <li className="rounded border bg-background/50 px-3 py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className={`text-[12.5px] font-medium ${kindTone(incident.kind)}`}>
          <span aria-hidden>● </span>
          {kindLabel(incident.kind)}
        </span>
        <span className="font-mono text-[11px] text-muted-foreground">
          {stamp(incident.at)}
          <span className="text-muted-foreground/70">{incident.seq === null ? "（机器时钟）" : `（机器时钟 · seq ${incident.seq}）`}</span>
        </span>
      </div>

      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        {lastSample ? (
          <>
            <span>最后在忙：<span className="text-foreground/90">{activityLabel(lastSample.activity)}</span></span>
            <span>内存 <span className="font-mono text-foreground/90">{pct(lastSample.mem_used_pct)}</span></span>
            <span>load1 <span className="font-mono text-foreground/90">{lastSample.load1}</span></span>
          </>
        ) : detail ? (
          <span>没有附带最后一条采样（机器重启时可能为空）。</span>
        ) : (
          <span>崩溃记录没有附带详细信息（delivered={incident.delivered ?? "服务未提供"}）。</span>
        )}
        {bootChanged === true ? <span className="text-warning">boot_id 已变化</span> : null}
        <span className="text-muted-foreground/70">控制面{relativeTime(incident.receivedAt)}收到</span>
      </div>

      {kernel.length > 0 ? (
        <>
          <button
            type="button"
            onClick={() => setOpen((value) => !value)}
            aria-expanded={open}
            className="mt-1.5 inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {open ? <ChevronDown className="size-3" aria-hidden /> : <ChevronRight className="size-3" aria-hidden />}
            {open ? "收起内核尾部" : `展开内核尾部（dmesg 最后 ${kernel.length} 行）`}
          </button>
          {open ? (
            <pre className="mt-1.5 max-h-56 overflow-auto rounded border bg-background px-2.5 py-2 font-mono text-[11px] leading-5 whitespace-pre-wrap break-all">
              {kernel.join("\n")}
            </pre>
          ) : null}
        </>
      ) : (
        <p className="mt-1 text-[11px] text-muted-foreground/80">这条事件没有附带内核日志（dmesg 尾部为空）。</p>
      )}
    </li>
  );
}

// ---------------------------------------------------------------- body

/** Exported for the test: rendering the panel would need a live service, while
 *  this is the whole body given a payload. */
export function BlackBoxBody({ data }: { data: BlackBoxView }) {
  useNow(10000); // keeps “N 秒前” honest while the panel stays open

  const samples = useMemo(() => [...data.samples].sort((a, b) => a.seq - b.seq), [data.samples]);
  const events = useMemo(() => [...data.events].sort((a, b) => a.at - b.at), [data.events]);
  const incidents = useMemo(() => incidentsOf(data), [data]);

  const last = samples.length > 0 ? samples[samples.length - 1] : null;
  const window = sequenceWindow(data, samples);
  const gaps = gapRanges(data, samples, window);
  const holes = useMemo(() => timeHoles(samples), [samples]);
  const longestHole = holes.reduce((max, hole) => Math.max(max, hole.seconds), 0);

  const lateBy = last ? Math.round(last.received_at - last.at) : 0;
  const kinds = Array.from(new Set(incidents.map((incident) => incident.kind)));
  const lastIncident = incidents[incidents.length - 1] ?? null;
  const lateTail = last && lastIncident && Math.abs(lastIncident.receivedAt - lastIncident.at) > 60;

  return (
    <div>
      <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-6">
        <Stat
          label="最后一次记录"
          value={last ? stamp(last.at) : "无采样"}
          sub={last ? `机器时钟 · 控制面${relativeTime(last.received_at)}收到` : "只有事件，没有采样"}
        />
        <Stat
          label="静默时长"
          value={typeof data.silent_for === "number" ? duration(data.silent_for) : "—"}
          sub={typeof data.silent_for === "number" ? "距控制面最后一次收到样本" : "服务未提供静默时长"}
        />
        <Stat
          label="当时在忙"
          value={last ? activityLabel(last.activity) : "—"}
          sub={last ? `内存 ${pct(last.mem_used_pct)} · load1 ${last.load1} · 已运行 ${duration(last.uptime_s)}` : undefined}
        />
        <Stat
          label="丢数据"
          value={gaps.length > 0 ? `${gaps.length} 段` : "0 段"}
          sub={
            gaps.length > 0
              ? `序号缺失：${gaps.slice(0, 3).map(([from, to]) => `${from}–${to}`).join("、")}${gaps.length > 3 ? " 等" : ""}`
              : `已收到 ${samples.length} 条采样，序号连续`
          }
          tone={gaps.length > 0 ? "warn" : undefined}
        />
        <Stat
          label="沉默"
          value={holes.length > 0 ? `${holes.length} 段` : "0 段"}
          sub={
            holes.length > 0
              ? `序号连续但时间跳跃，最长 ${duration(longestHole)}`
              : "没有超过预期的采样时间跳跃"
          }
          tone={holes.length > 0 ? "bad" : undefined}
        />
        <Stat
          label="崩溃事件"
          value={kinds.length > 0 ? kinds.map(kindShort).join(" / ") : "无"}
          sub={incidents.length > 0 ? `共 ${incidents.length} 条` : "本次记录范围内没有"}
          tone={kinds.length > 0 ? "bad" : undefined}
        />
      </dl>

      {samples.length > 0 && window ? (
        <>
          <TimeGapSummary gaps={gaps} holes={holes} />
          <Timeline samples={samples} events={events} gaps={gaps} holes={holes} window={window} />
        </>
      ) : (
        <div className="mt-4">
          <Notice tone="warn">没有可画的采样，只有崩溃事件记录。缺失的采样不会被补出来。</Notice>
        </div>
      )}

      <div className="mt-4">
        <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">崩溃与中断事件</h3>
          <span className="text-[11px] text-muted-foreground/70">按机器时钟 at 排序</span>
        </div>
        {incidents.length > 0 ? (
          <ul className="space-y-1.5">
            {incidents.map((incident, index) => (
              <IncidentItem key={`${incident.kind}-${incident.at}-${index}`} incident={incident} />
            ))}
          </ul>
        ) : (
          <p className="rounded border border-dashed bg-background/40 px-3 py-3 text-[12px] text-muted-foreground">
            记录范围内没有崩溃或重启事件。机器可能只是停止上报，而不是崩溃。
          </p>
        )}
      </div>

      <div className="mt-4 flex flex-wrap items-start gap-2 border-t pt-3 text-[11px] leading-5 text-muted-foreground">
        <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <p className="min-w-0 flex-1">
          <span className="font-mono">at</span> 是机器本机时钟，<span className="font-mono">received_at</span> 是控制面时钟。
          {lateBy > 0 ? `最后一条样本补传晚了 ${duration(lateBy)}；` : "最后一条样本随到随报；"}
          {lateTail ? `崩溃事件也是事后才到的，比它发生的时刻晚了 ${duration(Math.abs(lastIncident.receivedAt - lastIncident.at))}。` : null}
          两种情况分开算：<strong className="font-medium text-foreground/80">丢数据</strong>是序号整段没到达（斜纹，断线不插值）；
          <strong className="font-medium text-foreground/80">沉默</strong>是序号连着但相邻两条采样相隔远超正常间隔（横向条纹），
          控件被杀死、进程挂住的时候就会出现后者，而前者是空的。
        </p>
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-muted-foreground/70">
        {data.spool_id ? <span>spool {data.spool_id}</span> : null}
        <span>seq {data.oldest_seq ?? samples[0]?.seq ?? "—"}–{data.newest_seq ?? last?.seq ?? "—"}</span>
        <span>采样 {data.samples_seen} 条 · 每 15 秒一条</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- panel

/**
 * Read-only view of one asset's spool tail. The panel answers exactly one
 * question — what was this machine doing in the minutes before it went silent —
 * and says so plainly when there is no record to answer it with.
 */
export function BlackBox({ assetId }: { assetId: string }) {
  const view = useService(() => readAssetBlackbox(assetId), [assetId], { pollMs: 30000 });

  return (
    <section aria-labelledby="blackbox-title" className="rounded-md border bg-card p-4 xl:col-span-2">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="blackbox-title" className="font-medium">失联前黑匣子</h2>
        <span className="text-xs text-muted-foreground">只读 · agent 在本机记录，控制面只做展示，每 30 秒刷新</span>
      </div>
      <Resource
        value={view}
        empty={(data) => data.samples.length === 0 && incidentsOf(data).length === 0}
        emptyText="本机尚未上报黑匣子记录或已超出保留期"
      >
        {(data) => <BlackBoxBody data={data} />}
      </Resource>
    </section>
  );
}
