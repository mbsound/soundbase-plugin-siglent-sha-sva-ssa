export const round1 = (v) => Math.round(v * 10) / 10;

// combines successive sweeps at the device's full sweep rate, so a polling host
// never misses a sweep regardless of how often it asks for a trace
export function createTraceAccumulator() {
  let held = null;
  let avgCount = 0;

  return {
    reset() {
      held = null;
      avgCount = 0;
    },
    apply(mode, raw) {
      if (mode === 'clear-write' || !held || held.length !== raw.length) {
        held = Array.from(raw);
        avgCount = 1;
        return held;
      }
      for (let i = 0; i < raw.length; i += 1) {
        if (mode === 'max-hold') held[i] = Math.max(held[i], raw[i]);
        else if (mode === 'min-hold') held[i] = Math.min(held[i], raw[i]);
        else if (mode === 'average') {
          held[i] = round1((held[i] * avgCount + raw[i]) / (avgCount + 1));
        }
      }
      if (mode === 'average') avgCount += 1;
      return held;
    },
  };
}

/**
 * Every raw sweep since the host last read a trace, combined per point: the
 * highest, the lowest and the power mean, and how many sweeps there were. A
 * host that polls slower than the device sweeps loses the sweeps in between;
 * this is how it gets their peaks back, whatever the trace mode.
 *
 * A NaN amplitude is a gap, not a reading: it never reaches max, min or the
 * mean, and a point with no reading at all is NaN (null once serialised).
 */
export function createSweepEnvelope() {
  let max = null;
  let min = null;
  let power = null;
  let samples = null;
  let count = 0;

  return {
    reset() {
      max = null;
      min = null;
      power = null;
      samples = null;
      count = 0;
    },
    add(raw) {
      if (!max || max.length !== raw.length) {
        max = new Array(raw.length).fill(NaN);
        min = new Array(raw.length).fill(NaN);
        power = new Array(raw.length).fill(0);
        samples = new Array(raw.length).fill(0);
        count = 0;
      }
      for (let i = 0; i < raw.length; i += 1) {
        const a = raw[i];
        if (typeof a !== 'number' || a !== a) continue;
        if (!(a <= max[i])) max[i] = a;
        if (!(a >= min[i])) min[i] = a;
        power[i] += 10 ** (a / 10);
        samples[i] += 1;
      }
      count += 1;
    },
    /** The envelope so far, or null when it stands for one sweep or none. */
    take() {
      if (count < 2) return null;
      return {
        sweepCount: count,
        maxDbm: max.slice(),
        minDbm: min.slice(),
        meanDbm: power.map((p, i) =>
          samples[i] > 0
            ? Math.round(1000 * Math.log10(p / samples[i])) / 100
            : NaN
        ),
      };
    },
  };
}
