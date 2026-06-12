/**
 * Pure helpers for the `kos_timewarp_*` tools - kept separate from
 * `kuniverse_ops.ts` so the closest-rate picker can be unit-tested without
 * dragging in the kerboscript builders.
 */

export interface RatePick {
  index: number;
  rate: number;
}

/**
 * Pick the rate-list index whose value is closest to `target`. Returns null
 * if the list is empty. On exact ties we return the FIRST hit, mirroring
 * how kOS itself resolves ambiguous SET RATE commands (it walks the list
 * left to right and picks the smaller index).
 */
export function pickClosestRateIndex(
  rates: ReadonlyArray<number>,
  target: number
): RatePick | null {
  if (rates.length === 0) return null;
  let bestIdx = 0;
  let bestDiff = Math.abs((rates[0] ?? 0) - target);
  for (let i = 1; i < rates.length; i++) {
    const r = rates[i] ?? 0;
    const diff = Math.abs(r - target);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return { index: bestIdx, rate: rates[bestIdx] ?? 0 };
}
