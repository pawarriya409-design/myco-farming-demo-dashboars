import React, { useEffect, useState, useCallback, useRef } from "react";
import Header from "./components/Header.jsx";
import IntroductionTab from "./components/IntroductionTab.jsx";
import ImpactTab from "./components/ImpactTab.jsx";
import { fetchCSVRemote, computeStats, withHumidity } from "./lib/data.js";
import { POLL_SECONDS, remoteConfigured } from "./lib/remoteData.js";
import { startLiveFeed, LIVE_ENABLED } from "./lib/liveFeed.js";

export default function App() {
  const [sites, setSites] = useState([]);
  const [currentSiteId, setCurrentSiteId] = useState(null);
  const [monitoring, setMonitoring] = useState([]);
  const [stats, setStats] = useState({});
  // Frozen snapshot of the CSV stats at load time. The Filtration Targets
  // visuals read from this so they stay static; gauges and KPIs use `stats`.
  const [targetStats, setTargetStats] = useState({});
  const [tab, setTab] = useState("intro");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  // { source: "remote" | "local", updatedAt: Date, remoteError?: string }
  const [dataStatus, setDataStatus] = useState(null);

  const site = sites.find((s) => s.site_id === currentSiteId) || null;
  const ready = Boolean(site) && monitoring.length > 0;

  // Refs so the live-feed callback always appends to the freshest rows and
  // site switches can stop/restart the feed without stale closures.
  const sitesRef = useRef([]);
  const rowsRef = useRef([]);
  const liveStopRef = useRef(null);

  const selectSite = useCallback(async (id, siteObj) => {
    setCurrentSiteId(id);
    try {
      const { headers, data, source, remoteError } = await fetchCSVRemote(id, `${import.meta.env.BASE_URL}data/monitoring_${id}.csv`);
      setDataStatus({ source, remoteError, updatedAt: new Date() });
      const rows = withHumidity(
        data.map((row) => {
          const o = {};
          headers.forEach((h, i) => (o[h] = row[i]));
          return o;
        })
      );
      rowsRef.current = rows;
      setMonitoring(rows);
      const initialStats = computeStats(rows);
      setStats(initialStats);
      // Freeze the Filtration Targets visuals on this load-time snapshot;
      // live ticks below update `stats` only, never `targetStats`.
      setTargetStats(initialStats);

      // Live mock-sensor feed: append realistic proxy readings on a timer,
      // seeded from the last CSV row. Recomputed stats flow into gauges and
      // KPIs (the Filtration Targets visuals stay on the frozen snapshot).
      if (liveStopRef.current) {
        liveStopRef.current();
        liveStopRef.current = null;
      }
      if (LIVE_ENABLED && rows.length) {
        liveStopRef.current = startLiveFeed({
          site: siteObj || sitesRef.current.find((s) => s.site_id === id) || {},
          rows,
          onTick: (row) => {
            const next = [...rowsRef.current, row].slice(-5000);
            rowsRef.current = next;
            setMonitoring(next);
            setStats(computeStats(next));
            setDataStatus({ source: "live", updatedAt: new Date() });
          },
        });
      }
    } catch (e) {
      console.error(e);
      if (liveStopRef.current) {
        liveStopRef.current();
        liveStopRef.current = null;
      }
      rowsRef.current = [];
      setMonitoring([]);
      setStats({});
      setTargetStats({});
    }
  }, []);

  const loadSites = useCallback(async () => {
    const { headers, data } = await fetchCSVRemote("sites", `${import.meta.env.BASE_URL}data/sites.csv`);
    const all = data.map((row) => {
      const o = {};
      headers.forEach((h, i) => (o[h] = row[i]));
      return o;
    });
    sitesRef.current = all;
    return all;
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const all = await loadSites();
        setSites(all);
        const first = all.find((s) => s.status === "Operational");
        if (first) await selectSite(first.site_id, first);
      } catch (e) {
        console.error(e);
        setError(e.message);
      } finally {
        setLoading(false);
      }
    })();
  }, [loadSites, selectSite]);

  // Stop the live feed when the app unmounts.
  useEffect(() => () => {
    if (liveStopRef.current) liveStopRef.current();
  }, []);

  // Manual refresh: re-pull sites + current site monitoring from the remote
  // source (Google Drive) when configured, otherwise from local CSVs.
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const all = await loadSites();
      setSites(all);
      if (currentSiteId)
        await selectSite(currentSiteId, sitesRef.current.find((s) => s.site_id === currentSiteId) || site);
    } catch (e) {
      console.error(e);
    } finally {
      setRefreshing(false);
    }
  }, [loadSites, selectSite, currentSiteId]);

  // Background polling so the dashboard stays current without clicking Refresh.
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    if (!POLL_SECONDS || !remoteConfigured()) return undefined;
    const id = setInterval(() => {
      if (!document.hidden) refreshRef.current();
    }, POLL_SECONDS * 1000);
    return () => clearInterval(id);
  }, []);

  return (
    <>
      <Header
        tab={tab}
        onTabChange={setTab}
        onRefresh={refresh}
        refreshing={refreshing}
        dataStatus={dataStatus}
      />

      <main className="app-main">
        <section className={`tab-panel${tab === "intro" ? " is-active" : ""}`}>
          {ready && <IntroductionTab sites={sites} site={site} stats={stats} rows={monitoring} targetStats={targetStats} />}
        </section>
        <section className={`tab-panel${tab === "impact" ? " is-active" : ""}`}>
          {ready && <ImpactTab site={site} stats={stats} rows={monitoring} targetStats={targetStats} />}
        </section>
      </main>

      <footer className="app-footer">
        {site ? (
          <>
            Data: {site.site_name} · {monitoring.length.toLocaleString()} readings · MycoFarming
            Water Filtration{dataStatus?.source === "live" && " · Simulated proxy sensor feed"}
          </>
        ) : (
          "MycoFarming Water Filtration"
        )}
      </footer>

      {loading && (
        <div className="overlay">
          <div className="spinner" />
          <div className="overlay__text">Loading MycoFarming dashboard…</div>
        </div>
      )}
      {error && !loading && (
        <div className="overlay">
          <div className="overlay__text">Failed to load data: {error}</div>
        </div>
      )}
    </>
  );
}
