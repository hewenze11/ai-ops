// Pure helpers for the logs page, kept out of the route file so they can be
// unit-tested and so the route module only exports its Route.
import type { LogItem } from './service';

export type Level = 'INFO' | 'WARN' | 'ERROR';
export const colors: Record<Level, string> = { INFO: 'text-success', WARN: 'text-warning', ERROR: 'text-destructive' };

/**
 * The service has no severity column, so the level is read off the event name
 * with the same rule the server uses to count `error_events` in log groups
 * (failed / rejected), widened to the other failure words the engine emits.
 */
export function levelOf(item: Pick<LogItem, 'kind' | 'event'>): Level {
  const event = item.event || '';
  if (/fail|error|reject|denied|timeout|unreachable|expired|abandon/i.test(event)) return 'ERROR';
  if (item.kind === 'alarm' || /awaiting|waiting|cancel|retry|blocked|offline|masked/i.test(event)) return 'WARN';
  return 'INFO';
}

const pad = (n: number) => String(n).padStart(2, '0');
export function stamp(seconds: number) {
  const d = new Date(seconds * 1000);
  return { date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, time: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` };
}
/** datetime-local value -> epoch seconds; the end bound includes its whole minute. */
export function bound(value: string, end: boolean): number | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  if (Number.isNaN(ms)) return null;
  return ms / 1000 + (end && value.length === 16 ? 59.999 : 0);
}
export function inRange(ts: number, from: string, to: string) {
  const lo = bound(from, false);
  const hi = bound(to, true);
  return (lo === null || ts >= lo) && (hi === null || ts <= hi);
}
export function mergeNewest<T extends { id: string; timestamp: number }>(fresh: T[], current: T[]) {
  const seen = new Set(current.map((row) => row.id));
  const added = fresh.filter((row) => !seen.has(row.id));
  return added.length ? [...added, ...current].sort((a, b) => b.timestamp - a.timestamp) : current;
}

