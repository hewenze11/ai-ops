// The timestamp arithmetic behind the black box, kept out of the component so
// it can be tested with plain numbers.
//
// Two failure modes live here and they are not the same question:
//   - lost data: a seq number never arrived (the payload's `gap_ranges`);
//   - silence:   seqs stayed adjacent but the machine clock jumped, so there is
//                a stretch of wall time with no sample in it.
//
// An agent killed for 5m27s produced the second and not the first, and a panel
// that only measured the first reported "no gap" while drawing 327 seconds as
// wide as 15.

import type { BlackBoxSample } from "./service";

/** A stretch of wall-clock time with no sample in it, seqs still adjacent. */
export type TimeHole = { fromSeq: number; toSeq: number; seconds: number };

/** The spool writes one sample every 15s. Used as the cadence when there are
 *  too few deltas for a median to mean anything — with two samples the single
 *  delta may itself be the hole, and a median of it would hide exactly the
 *  incident this exists to find. */
const SPOOL_SECONDS = 15;

function medianOf(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const low = sorted[mid - 1] ?? 0;
  const high = sorted[mid] ?? 0;
  return (low + high) / 2;
}

/**
 * Finds the silences: adjacent samples whose `at` (machine clock, seconds)
 * differ by far more than the spool's own cadence. The cadence is the median
 * gap between neighbours, so a slow spool does not read as a hole, while a
 * 5m27s freeze does.
 *
 * Threshold is `max(30, 3*step)` seconds: three missed samples, never below
 * half a minute, so ordinary jitter and clock skew do not paint fake holes.
 */
export function timeHoles(samples: BlackBoxSample[]): TimeHole[] {
  if (samples.length < 2) return [];

  const deltas: number[] = [];
  for (let index = 1; index < samples.length; index += 1) {
    const previous = samples[index - 1];
    const current = samples[index];
    if (!previous || !current) continue;
    const delta = current.at - previous.at;
    if (Number.isFinite(delta) && delta > 0) deltas.push(delta);
  }
  const step = deltas.length >= 5 ? (medianOf(deltas) ?? SPOOL_SECONDS) : SPOOL_SECONDS;
  const threshold = Math.max(30, step * 3);

  const holes: TimeHole[] = [];
  for (let index = 1; index < samples.length; index += 1) {
    const previous = samples[index - 1];
    const current = samples[index];
    if (!previous || !current) continue;
    const delta = current.at - previous.at;
    if (!Number.isFinite(delta) || delta <= threshold) continue;
    holes.push({ fromSeq: previous.seq, toSeq: current.seq, seconds: Math.round(delta) });
  }
  return holes;
}
