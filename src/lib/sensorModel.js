// Realistic mock-sensor model for the MycoFarming dashboard.
//
// Generates proxy sensor readings that stay inside the physical envelopes
// observed in the bundled monitoring CSVs, with the same couplings a real
// installation would show:
//   * flow drives pressure (higher flow -> higher inlet pressure)
//   * outlet flow is always a little below inlet flow (retention/loss)
//   * temperature follows a diurnal cycle; the outlet runs ~0.4 °C warmer
//   * humidity is derived from temperature (warm air holds less moisture)
//   * phosphate/nitrogen inlets drift around the site baselines, with
//     occasional runoff flushes that spike both loads; removal efficiency
//     depends on temperature and flow, so outlet concentrations wander in
//     the same wide band as the historical CSVs (e.g. AA01 p_out 0.32–0.42)
//   * cumulative counters advance by integrating flow x concentration
//     over elapsed time, exactly as a real data logger would
//
// This is SIMULATED data for demonstration only — not real sensor telemetry.
// The Python mirror lives in scripts/mock_sensor.py (same constants).

function hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  }
  return h >>> 0;
}

// Deterministic PRNG (mulberry32) so a given site + starting row reproduces
// the same stream; the stream still varies between sites and reloads.
function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = (v, fallback) => {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isNaN(n) ? fallback : n;
};
const f = (v, d) => Number(v).toFixed(d);

// Approximate Gaussian noise (sum of 3 uniforms), std dev = sigma.
const gauss = (rand, sigma) => (rand() + rand() + rand() - 1.5) * 2 * sigma;

// Per-site climate/flow profile, calibrated from the bundled CSV history.
// Falls back to a generic temperate profile for unlisted sites.
const SITE_PROFILES = {
  AA01: { tempBase: 15.5, tempAmp: 2.2, flowFrac: 0.84 }, // Aa en Maas, NL
  WB02: { tempBase: 19.0, tempAmp: 2.6, flowFrac: 0.85 }, // Witteberg, ZA
  VN03: { tempBase: 26.0, tempAmp: 1.8, flowFrac: 0.88 }, // Mekong Delta, VN
  IN04: { tempBase: 24.0, tempAmp: 2.8, flowFrac: 0.84 }, // Punjab, IN
  BR05: { tempBase: 22.0, tempAmp: 2.2, flowFrac: 0.86 }, // Sao Paulo, BR
};
const DEFAULT_PROFILE = { tempBase: 18.0, tempAmp: 2.2, flowFrac: 0.85 };

export function createSensorState(site, lastRow) {
  const profile = SITE_PROFILES[site?.site_id] || DEFAULT_PROFILE;
  const rand = mulberry32(hashSeed(`${site?.site_id || "SITE"}:${lastRow?.timestamp || "0"}`));
  const capacity = num(site?.capacity_m3h, 10);
  return {
    site,
    profile,
    rand,
    capacity,
    // Random-walk anchors, seeded from the last real (CSV) reading.
    flowIn: num(lastRow?.flow_in_m3h, capacity * profile.flowFrac),
    tempIn: num(lastRow?.temp_in_c, profile.tempBase),
    pIn: num(lastRow?.p_in_mgL, num(site?.baseline_p_mgL, 0.42)),
    nIn: num(lastRow?.n_in_mgL, num(site?.baseline_n_mgL, 2.3)),
    ageHours: 0, // hours since the live feed started (biomass conditioning)
    event: null, // { kind: "warm" | "pressure", ticksLeft, magnitude }
    load: null, // { ticksLeft, mag } — runoff flush raising inlet nutrient loads
    prev: lastRow,
  };
}

// Produce the next reading. Mutates `state` (anchors, cumulative counters are
// read from state.prev) and returns a row object in the CSV schema, with
// string values formatted exactly like the bundled CSVs.
export function nextReading(state, nowMs) {
  const { rand, profile, capacity } = state;
  const prev = state.prev || {};
  const prevTs = new Date(prev.timestamp).getTime();
  const dtHours = clamp(
    Number.isNaN(prevTs) ? 1 / 12 : (nowMs - prevTs) / 3_600_000,
    0.02,
    1 // never integrate more than an hour (page left open / tab asleep)
  );
  const hour = new Date(nowMs).getUTCHours() + new Date(nowMs).getUTCMinutes() / 60;

  // Occasional short-lived disturbances (rare, so alerts stay meaningful).
  if (!state.event) {
    if (rand() < 0.012) state.event = { kind: "warm", ticksLeft: 3 + Math.floor(rand() * 4), magnitude: 1.5 + rand() * 1.0 };
    else if (rand() < 0.01) state.event = { kind: "pressure", ticksLeft: 2 + Math.floor(rand() * 3), magnitude: 0.1 + rand() * 0.08 };
  }
  const warmBoost = state.event?.kind === "warm" ? state.event.magnitude : 0;
  const pressureBoost = state.event?.kind === "pressure" ? state.event.magnitude : 0;
  if (state.event && --state.event.ticksLeft <= 0) state.event = null;

  // Flow: diurnal pump cycle (peak ~10:00) around ~85% of nameplate.
  const flowTarget = capacity * profile.flowFrac * (1 + 0.05 * Math.sin(((hour - 10) / 24) * 2 * Math.PI));
  state.flowIn = clamp(state.flowIn + (flowTarget - state.flowIn) * 0.25 + gauss(rand, capacity * 0.012), capacity * 0.6, capacity * 0.97);
  const flowOut = clamp(state.flowIn * (0.972 + gauss(rand, 0.006)), capacity * 0.5, state.flowIn);

  // Temperature: diurnal cycle (peak ~15:00) + random walk.
  const tempTarget = profile.tempBase + profile.tempAmp * Math.sin(((hour - 15) / 24) * 2 * Math.PI) + warmBoost;
  state.tempIn = clamp(state.tempIn + (tempTarget - state.tempIn) * 0.3 + gauss(rand, 0.12), 8, 32);
  const tempOut = clamp(state.tempIn + 0.45 + gauss(rand, 0.1), 8, 33);

  // Pressure rises with flow; outlet sits ~0.05 bar below inlet.
  const pressureIn = clamp(1.1 + state.flowIn * 0.009 + gauss(rand, 0.018) + pressureBoost, 0.85, 1.28);
  const pressureOut = clamp(pressureIn - 0.05 - rand() * 0.01, 0.8, 1.25);

  // Occasional runoff flush: inlet nutrient loads spike for several ticks,
  // then relax back — this is what makes outlet concentrations move visibly.
  if (!state.load && rand() < 0.015) {
    state.load = { ticksLeft: 4 + Math.floor(rand() * 6), mag: 0.12 + rand() * 0.16 };
  }
  const loadMag = state.load?.mag ?? 0;
  if (state.load && --state.load.ticksLeft <= 0) state.load = null;

  // Inlet nutrient loads: slow random walk around the site baselines
  // (gentle pull + larger noise, so they drift over minutes, not seconds).
  const pBase = num(state.site?.baseline_p_mgL, 0.42);
  const nBase = num(state.site?.baseline_n_mgL, 2.3);
  const pTargetIn = pBase * (state.load ? 1.06 + loadMag : 0.99);
  const nTargetIn = nBase * (state.load ? 1.04 + loadMag : 0.96);
  state.pIn = clamp(state.pIn + (pTargetIn - state.pIn) * 0.06 + gauss(rand, 0.011), pBase * 0.5, pBase * 1.35);
  state.nIn = clamp(state.nIn + (nTargetIn - state.nIn) * 0.06 + gauss(rand, 0.055), nBase * 0.55, nBase * 1.4);

  // Removal efficiency: mycelium works better warm, and less well at high
  // flow (shorter contact time); slowly improves as biomass conditions.
  const flowFrac = state.flowIn / capacity;
  const effP = clamp(
    0.17 + 0.004 * (state.tempIn - 15) + Math.min(0.05, state.ageHours * 0.0004) - (flowFrac - 0.85) * 0.25 + gauss(rand, 0.025),
    0.08, 0.38
  );
  const effN = clamp(
    0.09 + 0.0025 * (state.tempIn - 15) + Math.min(0.035, state.ageHours * 0.00025) - (flowFrac - 0.85) * 0.18 + gauss(rand, 0.015),
    0.03, 0.22
  );
  const pOut = clamp(state.pIn * (1 - effP), num(state.site?.target_p_mgL, 0.08) * 0.5, pBase * 1.05);
  const nOut = clamp(state.nIn * (1 - effN), num(state.site?.target_n_mgL, 1.8) * 0.6, nBase * 1.15);

  // Humidity derived from temperature, outlet slightly more saturated.
  const humidityIn = clamp(96 - (state.tempIn - 15) * 1.6 + gauss(rand, 1.2), 35, 98);
  const humidityOut = clamp(humidityIn + 4 + gauss(rand, 0.8), 40, 99);

  // Cumulative counters: integrate flow x concentration over dt.
  const volume = num(prev.water_treated_m3_cum, 0) + flowOut * dtHours;
  const nRemoved = num(prev.n_removed_kg_cum, 0) + ((state.nIn - nOut) * flowOut * dtHours) / 1000;
  const pRemoved = num(prev.p_removed_kg_cum, 0) + ((state.pIn - pOut) * flowOut * dtHours) / 1000;
  const electricity = num(prev.electricity_kwh_cum, 0) + flowOut * dtHours * 0.02; // ~0.02 kWh/m³ as in the CSVs
  const co2 = electricity * 0.33;

  state.ageHours += dtHours;
  const d = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, "0");
  const row = {
    // Local-time ISO (no zone), matching the CSV history format.
    timestamp: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
    flow_in_m3h: f(state.flowIn, 3),
    flow_out_m3h: f(flowOut, 3),
    temp_in_c: f(state.tempIn, 2),
    temp_out_c: f(tempOut, 2),
    pressure_in_bar: f(pressureIn, 3),
    pressure_out_bar: f(pressureOut, 3),
    p_in_mgL: f(state.pIn, 4),
    p_out_mgL: f(pOut, 4),
    n_in_mgL: f(state.nIn, 4),
    n_out_mgL: f(nOut, 4),
    water_treated_m3_cum: f(volume, 1),
    n_removed_kg_cum: f(nRemoved, 3),
    p_removed_kg_cum: f(pRemoved, 4),
    electricity_kwh_cum: f(electricity, 1),
    co2_kg_cum: f(co2, 1),
    humidity_in_pct: f(humidityIn, 1),
    humidity_out_pct: f(humidityOut, 1),
  };
  state.prev = row;
  return row;
}
