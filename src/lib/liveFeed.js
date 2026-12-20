// Browser live feed: appends mock-sensor readings (see sensorModel.js) on a
// timer, seeded from the last row of the site's CSV history. This is what
// makes the gauges, filtration targets, Impact KPIs and compliance chart
// move in real time without any backend. Set VITE_LIVE_SIMULATION=false to
// disable and return to static CSV data.

import { createSensorState, nextReading } from "./sensorModel.js";

export const LIVE_ENABLED = import.meta.env.VITE_LIVE_SIMULATION !== "false";
export const LIVE_TICK_MS = Math.max(1000, Number(import.meta.env.VITE_LIVE_TICK_MS ?? 5000));

// Start ticking. `rows` is the loaded history (last row seeds the model).
// Returns a stop function. Ticks use a timeout chain so a slow tab never
// bursts catch-up readings.
export function startLiveFeed({ site, rows, onTick }) {
  const state = createSensorState(site, rows[rows.length - 1]);
  let stopped = false;
  let timer = null;

  const tick = () => {
    if (stopped) return;
    onTick(nextReading(state, Date.now()));
    timer = setTimeout(tick, LIVE_TICK_MS);
  };
  timer = setTimeout(tick, 1200); // first reading shortly after load

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
