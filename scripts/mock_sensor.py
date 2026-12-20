#!/usr/bin/env python3
"""Mock sensor script for the MycoFarming dashboard (SIMULATED data only).

Appends realistic proxy sensor readings to public/data/monitoring_<SITE>.csv
for every Operational site in public/data/sites.csv. The model mirrors
src/lib/sensorModel.js: diurnal flow/temperature, flow-driven pressure,
inlet nutrient loads wandering around site baselines, slow biomass
conditioning (outlet concentrations drift toward targets), and cumulative
counters integrated from flow x concentration. Values are clamped to the
physical envelopes seen in the historical CSVs.

Usage:
    python scripts/mock_sensor.py [--steps N] [--interval-seconds S]
                                  [--seed N] [--dry-run] [--sites AA01,WB02]

--steps appends N rows per site (default 1). --interval-seconds is the
simulated spacing between rows (default 3600, matching the historical
hourly CSVs). Safe to run repeatedly: each run seeds from the last row of
the CSV, so counters and random walks continue seamlessly.

Free-cloud option: .github/workflows/mock-sensor.yml runs this script on a
cron (every 15 minutes) and commits the updated CSVs, which GitHub Pages
then serves. No paid service needed.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import random
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = REPO_ROOT / "public" / "data"

FIELDNAMES = [
    "timestamp", "flow_in_m3h", "flow_out_m3h", "temp_in_c", "temp_out_c",
    "pressure_in_bar", "pressure_out_bar", "p_in_mgL", "p_out_mgL",
    "n_in_mgL", "n_out_mgL", "water_treated_m3_cum", "n_removed_kg_cum",
    "p_removed_kg_cum", "electricity_kwh_cum", "co2_kg_cum",
    "humidity_in_pct", "humidity_out_pct",
]
# The historical CSVs predate the humidity channel; keep them as-is.
BASE_FIELDS = FIELDNAMES[:16]

# Same per-site climate/flow profiles as src/lib/sensorModel.js.
SITE_PROFILES = {
    "AA01": {"temp_base": 15.5, "temp_amp": 2.2, "flow_frac": 0.84},
    "WB02": {"temp_base": 19.0, "temp_amp": 2.6, "flow_frac": 0.85},
    "VN03": {"temp_base": 26.0, "temp_amp": 1.8, "flow_frac": 0.88},
    "IN04": {"temp_base": 24.0, "temp_amp": 2.8, "flow_frac": 0.84},
    "BR05": {"temp_base": 22.0, "temp_amp": 2.2, "flow_frac": 0.86},
}
DEFAULT_PROFILE = {"temp_base": 18.0, "temp_amp": 2.2, "flow_frac": 0.85}


def clamp(v, lo, hi):
    return min(hi, max(lo, v))


def num(v, fallback):
    try:
        return float(v)
    except (TypeError, ValueError):
        return fallback


def fmt(v, digits):
    return f"{v:.{digits}f}"


def seed_from(site_id, timestamp, explicit_seed):
    if explicit_seed is not None:
        return explicit_seed
    return int(hashlib.md5(f"{site_id}:{timestamp}".encode()).hexdigest()[:8], 16)


class SensorState:
    def __init__(self, site, last_row, rng):
        self.site = site
        self.profile = SITE_PROFILES.get(site["site_id"], DEFAULT_PROFILE)
        self.rng = rng
        self.capacity = num(site.get("capacity_m3h"), 10.0)
        self.flow_in = num(last_row.get("flow_in_m3h"), self.capacity * self.profile["flow_frac"])
        self.temp_in = num(last_row.get("temp_in_c"), self.profile["temp_base"])
        self.p_in = num(last_row.get("p_in_mgL"), num(site.get("baseline_p_mgL"), 0.42))
        self.n_in = num(last_row.get("n_in_mgL"), num(site.get("baseline_n_mgL"), 2.3))
        self.age_hours = 0.0
        self.event = None
        self.load = None  # {ticks_left, mag} — runoff flush raising inlet loads
        self.prev = last_row

    def gauss(self, sigma):
        return (self.rng.random() + self.rng.random() + self.rng.random() - 1.5) * 2 * sigma

    def next_reading(self, now):
        rng, profile, capacity = self.rng, self.profile, self.capacity
        prev = self.prev or {}
        try:
            prev_ts = datetime.fromisoformat(prev["timestamp"])
        except (KeyError, ValueError):
            prev_ts = now - timedelta(hours=1)
        dt_hours = clamp((now - prev_ts).total_seconds() / 3600.0, 0.02, 1.0)
        hour = now.hour + now.minute / 60.0

        if not self.event:
            r = rng.random()
            if r < 0.012:
                self.event = {"kind": "warm", "ticks_left": 3 + int(rng.random() * 4),
                              "magnitude": 1.5 + rng.random()}
            elif r < 0.022:
                self.event = {"kind": "pressure", "ticks_left": 2 + int(rng.random() * 3),
                              "magnitude": 0.10 + rng.random() * 0.08}
        warm_boost = self.event["magnitude"] if self.event and self.event["kind"] == "warm" else 0.0
        pressure_boost = self.event["magnitude"] if self.event and self.event["kind"] == "pressure" else 0.0
        if self.event:
            self.event["ticks_left"] -= 1
            if self.event["ticks_left"] <= 0:
                self.event = None

        flow_target = capacity * profile["flow_frac"] * (1 + 0.05 * math.sin(((hour - 10) / 24) * 2 * math.pi))
        self.flow_in = clamp(
            self.flow_in + (flow_target - self.flow_in) * 0.25 + self.gauss(capacity * 0.012),
            capacity * 0.6, capacity * 0.97)
        flow_out = clamp(self.flow_in * (0.972 + self.gauss(0.006)), capacity * 0.5, self.flow_in)

        temp_target = profile["temp_base"] + profile["temp_amp"] * math.sin(((hour - 15) / 24) * 2 * math.pi) + warm_boost
        self.temp_in = clamp(self.temp_in + (temp_target - self.temp_in) * 0.3 + self.gauss(0.12), 8, 32)
        temp_out = clamp(self.temp_in + 0.45 + self.gauss(0.1), 8, 33)

        pressure_in = clamp(1.1 + self.flow_in * 0.009 + self.gauss(0.018) + pressure_boost, 0.85, 1.28)
        pressure_out = clamp(pressure_in - 0.05 - rng.random() * 0.01, 0.8, 1.25)

        # Occasional runoff flush: inlet nutrient loads spike for several
        # ticks, then relax back — makes outlet concentrations move visibly.
        if not self.load and rng.random() < 0.015:
            self.load = {"ticks_left": 4 + int(rng.random() * 6), "mag": 0.12 + rng.random() * 0.16}
        load_mag = self.load["mag"] if self.load else 0.0
        if self.load:
            self.load["ticks_left"] -= 1
            if self.load["ticks_left"] <= 0:
                self.load = None

        # Inlet nutrient loads: slow random walk around the site baselines.
        p_base = num(self.site.get("baseline_p_mgL"), 0.42)
        n_base = num(self.site.get("baseline_n_mgL"), 2.3)
        p_target_in = p_base * (1.06 + load_mag if self.load else 0.99)
        n_target_in = n_base * (1.04 + load_mag if self.load else 0.96)
        self.p_in = clamp(self.p_in + (p_target_in - self.p_in) * 0.06 + self.gauss(0.011),
                          p_base * 0.5, p_base * 1.35)
        self.n_in = clamp(self.n_in + (n_target_in - self.n_in) * 0.06 + self.gauss(0.055),
                          n_base * 0.55, n_base * 1.4)

        # Removal efficiency: better warm, worse at high flow (contact time),
        # slowly improves as the biomass conditions.
        flow_frac = self.flow_in / capacity
        eff_p = clamp(0.17 + 0.004 * (self.temp_in - 15) + min(0.05, self.age_hours * 0.0004)
                      - (flow_frac - 0.85) * 0.25 + self.gauss(0.025), 0.08, 0.38)
        eff_n = clamp(0.09 + 0.0025 * (self.temp_in - 15) + min(0.035, self.age_hours * 0.00025)
                      - (flow_frac - 0.85) * 0.18 + self.gauss(0.015), 0.03, 0.22)
        p_out = clamp(self.p_in * (1 - eff_p), num(self.site.get("target_p_mgL"), 0.08) * 0.5, p_base * 1.05)
        n_out = clamp(self.n_in * (1 - eff_n), num(self.site.get("target_n_mgL"), 1.8) * 0.6, n_base * 1.15)

        humidity_in = clamp(96 - (self.temp_in - 15) * 1.6 + self.gauss(1.2), 35, 98)
        humidity_out = clamp(humidity_in + 4 + self.gauss(0.8), 40, 99)

        volume = num(prev.get("water_treated_m3_cum"), 0.0) + flow_out * dt_hours
        n_removed = num(prev.get("n_removed_kg_cum"), 0.0) + ((self.n_in - n_out) * flow_out * dt_hours) / 1000
        p_removed = num(prev.get("p_removed_kg_cum"), 0.0) + ((self.p_in - p_out) * flow_out * dt_hours) / 1000
        electricity = num(prev.get("electricity_kwh_cum"), 0.0) + flow_out * dt_hours * 0.02
        co2 = electricity * 0.33

        self.age_hours += dt_hours
        row = {
            "timestamp": now.strftime("%Y-%m-%dT%H:%M:%S"),
            "flow_in_m3h": fmt(self.flow_in, 3),
            "flow_out_m3h": fmt(flow_out, 3),
            "temp_in_c": fmt(self.temp_in, 2),
            "temp_out_c": fmt(temp_out, 2),
            "pressure_in_bar": fmt(pressure_in, 3),
            "pressure_out_bar": fmt(pressure_out, 3),
            "p_in_mgL": fmt(self.p_in, 4),
            "p_out_mgL": fmt(p_out, 4),
            "n_in_mgL": fmt(self.n_in, 4),
            "n_out_mgL": fmt(n_out, 4),
            "water_treated_m3_cum": fmt(volume, 1),
            "n_removed_kg_cum": fmt(n_removed, 3),
            "p_removed_kg_cum": fmt(p_removed, 4),
            "electricity_kwh_cum": fmt(electricity, 1),
            "co2_kg_cum": fmt(co2, 1),
            "humidity_in_pct": fmt(humidity_in, 1),
            "humidity_out_pct": fmt(humidity_out, 1),
        }
        self.prev = row
        return row


def read_csv(path):
    with path.open(newline="", encoding="utf-8") as fh:
        reader = csv.DictReader(fh)
        return reader.fieldnames or [], list(reader)


def append_rows(path, fieldnames, rows):
    # Preserve the file's existing columns; append humidity only if the
    # header already has it, otherwise keep the historical 16-column layout.
    with path.open("a", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=fieldnames, lineterminator="\n")
        for row in rows:
            writer.writerow({k: row.get(k, "") for k in fieldnames})


def main(argv=None):
    parser = argparse.ArgumentParser(description="Append mock sensor readings to dashboard CSVs.")
    parser.add_argument("--steps", type=int, default=1, help="Rows to append per site (default: 1)")
    parser.add_argument("--interval-seconds", type=float, default=3600,
                        help="Simulated spacing between rows (default: 3600)")
    parser.add_argument("--seed", type=int, default=None, help="Fixed RNG seed (default: derived from site+last row)")
    parser.add_argument("--sites", default=None, help="Comma-separated site ids (default: all Operational)")
    parser.add_argument("--dry-run", action="store_true", help="Print generated rows without writing")
    args = parser.parse_args(argv)

    sites_path = DATA_DIR / "sites.csv"
    _, sites = read_csv(sites_path)
    wanted = {s.strip() for s in args.sites.split(",")} if args.sites else None
    selected = [s for s in sites
                if (wanted is None and s.get("status") == "Operational") or (wanted and s["site_id"] in wanted)]
    if not selected:
        print("No matching sites found.", file=sys.stderr)
        return 1

    for site in selected:
        path = DATA_DIR / f"monitoring_{site['site_id']}.csv"
        if not path.exists():
            print(f"Skipping {site['site_id']}: no monitoring file.", file=sys.stderr)
            continue
        fieldnames, rows = read_csv(path)
        if not rows:
            print(f"Skipping {site['site_id']}: empty file.", file=sys.stderr)
            continue
        state = SensorState(site, rows[-1], random.Random(seed_from(site["site_id"], rows[-1]["timestamp"], args.seed)))
        last_ts = datetime.fromisoformat(rows[-1]["timestamp"])
        new_rows = []
        for _ in range(max(1, args.steps)):
            last_ts += timedelta(seconds=args.interval_seconds)
            new_rows.append(state.next_reading(last_ts.replace(tzinfo=None)))
        if args.dry_run:
            print(json.dumps(new_rows, indent=2))
        else:
            append_rows(path, fieldnames, new_rows)
            print(f"{site['site_id']}: appended {len(new_rows)} reading(s), last {new_rows[-1]['timestamp']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
