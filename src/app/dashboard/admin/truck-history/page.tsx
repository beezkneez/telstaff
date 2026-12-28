"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  TRUCK_CATEGORIES,
  type TruckCategory,
  type TruckHistoryJobStatus,
  type TruckHistoryPerson,
  type TruckHistoryResponse,
} from "@/lib/truck-categories";

type Preset = "ytd" | "30" | "90" | "365" | "custom";
type SortKey = "shifts" | TruckCategory;

const PRESETS: { key: Preset; label: string }[] = [
  { key: "ytd", label: "YTD" },
  { key: "30", label: "30 Days" },
  { key: "90", label: "90 Days" },
  { key: "365", label: "12 Months" },
  { key: "custom", label: "Custom" },
];

const STATIONS = Array.from({ length: 31 }, (_, i) => i + 1);
const CAT = Object.fromEntries(TRUCK_CATEGORIES.map((c) => [c.key, c])) as Record<
  TruckCategory,
  (typeof TRUCK_CATEGORIES)[number]
>;
// Used for the time estimate before the job has measured its own pace.
const DEFAULT_SCRAPE_MS = 45_000;

function today(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Edmonton" });
}

function presetRange(preset: Preset): { from: string; to: string } {
  const to = today();
  if (preset === "ytd") return { from: `${to.slice(0, 4)}-01-01`, to };
  const days = preset === "30" ? 30 : preset === "90" ? 90 : 365;
  const d = new Date(to + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - (days - 1));
  return { from: d.toISOString().slice(0, 10), to };
}

function formatDuration(ms: number): string {
  const mins = Math.round(ms / 60000);
  if (mins < 1) return "under a minute";
  if (mins < 60) return `~${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `~${h}h${m ? ` ${m}m` : ""}`;
}

function appearances(p: TruckHistoryPerson): number {
  return Object.values(p.byCategory).reduce((s, n) => s + (n ?? 0), 0);
}

function metricValue(p: TruckHistoryPerson, sortBy: SortKey, share: boolean): number {
  if (sortBy === "shifts") return p.shifts;
  const n = p.byCategory[sortBy] ?? 0;
  if (!share) return n;
  const total = appearances(p);
  return total ? n / total : 0;
}

function formatMetric(v: number, sortBy: SortKey, share: boolean): string {
  if (share && sortBy !== "shifts") return `${Math.round(v * 100)}%`;
  return String(v);
}

function displayName(name: string): string {
  const [last, first] = name.split(",").map((s) => s.trim());
  return first ? `${first} ${last}` : name;
}

export default function TruckHistoryPage() {
  const [platoons, setPlatoons] = useState<string[]>(["1"]);
  const [station, setStation] = useState<string>("1");
  const [preset, setPreset] = useState<Preset>("ytd");
  const [range, setRange] = useState(() => presetRange("ytd"));
  const [ready, setReady] = useState(false);

  const [data, setData] = useState<TruckHistoryResponse | null>(null);
  const [job, setJob] = useState<TruckHistoryJobStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [force, setForce] = useState(false);

  const [sortBy, setSortBy] = useState<SortKey>("shifts");
  const [share, setShare] = useState(false);
  const [minShifts, setMinShifts] = useState(3);
  const [view, setView] = useState<"chart" | "table">("chart");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number; title: string; body: string } | null>(null);

  // Start on the admin's own platoon and station.
  useEffect(() => {
    fetch("/api/profile")
      .then((r) => r.json())
      .then((d) => {
        if (d.profile?.platoon) setPlatoons([String(d.profile.platoon)]);
        if (d.profile?.homeStation) setStation(String(d.profile.homeStation));
      })
      .catch(() => {})
      .finally(() => setReady(true));
  }, []);

  const query = useMemo(() => {
    const p = new URLSearchParams({
      platoons: platoons.join(","),
      station,
      from: range.from,
      to: range.to,
    });
    return p.toString();
  }, [platoons, station, range]);

  const load = useCallback(async () => {
    if (platoons.length === 0) {
      setData(null);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/api/admin/truck-history?${query}`);
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || "Failed to load");
      setData(d);
      setJob(d.job);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    } finally {
      setLoading(false);
    }
  }, [query, platoons.length]);

  useEffect(() => {
    if (ready) load();
  }, [ready, load]);

  // Poll the scrape job while it runs, then reload the leaderboard when it finishes.
  const wasRunning = useRef(false);
  useEffect(() => {
    if (!job?.running) return;
    wasRunning.current = true;
    const id = setInterval(async () => {
      const d = await fetch("/api/admin/truck-history?action=status").then((r) => r.json()).catch(() => null);
      if (d?.job) setJob(d.job);
    }, 3000);
    return () => clearInterval(id);
  }, [job?.running]);

  useEffect(() => {
    if (job && !job.running && wasRunning.current) {
      wasRunning.current = false;
      setMessage(
        job.cancelled
          ? `Scrape stopped after ${job.done} of ${job.total} shifts`
          : `Scrape finished — ${job.done - job.failed} saved${job.failed ? `, ${job.failed} failed` : ""}`
      );
      load();
    }
  }, [job, load]);

  useEffect(() => {
    if (!message) return;
    const t = setTimeout(() => setMessage(""), 5000);
    return () => clearTimeout(t);
  }, [message]);

  async function startScrape() {
    const res = await fetch("/api/admin/truck-history", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "scrape", platoons, station, from: range.from, to: range.to, force }),
    });
    const d = await res.json();
    if (d.job) setJob(d.job);
    if (!res.ok) setError(d.error || "Could not start scrape");
    else if (!d.started) setMessage(d.message);
  }

  async function cancelScrape() {
    const d = await fetch("/api/admin/truck-history", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "cancel" }),
    }).then((r) => r.json());
    if (d.job) setJob(d.job);
  }

  function togglePlatoon(p: string) {
    setPlatoons((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p].sort()));
  }

  function choosePreset(p: Preset) {
    setPreset(p);
    if (p !== "custom") setRange(presetRange(p));
  }

  // Ranked, filtered list for the current sort.
  const ranked = useMemo(() => {
    if (!data) return [];
    return data.people
      .filter((p) => p.shifts >= minShifts)
      .map((p) => ({ p, value: metricValue(p, sortBy, share) }))
      .sort((a, b) => b.value - a.value || b.p.shifts - a.p.shifts || a.p.name.localeCompare(b.p.name));
  }, [data, minShifts, sortBy, share]);

  // Categories that actually appear, in fixed order — with the sorted one first so its
  // segment sits on the baseline and lines up row to row.
  const categories = useMemo(() => {
    const present = TRUCK_CATEGORIES.filter((c) => data?.people.some((p) => (p.byCategory[c.key] ?? 0) > 0));
    if (sortBy === "shifts") return present;
    return [...present.filter((c) => c.key === sortBy), ...present.filter((c) => c.key !== sortBy)];
  }, [data, sortBy]);

  const maxAppearances = useMemo(
    () => Math.max(1, ...ranked.map(({ p }) => appearances(p))),
    [ranked]
  );

  const categoryTotals = useMemo(() => {
    const t: Partial<Record<TruckCategory, number>> = {};
    for (const { p } of ranked) {
      for (const c of TRUCK_CATEGORIES) t[c.key] = (t[c.key] ?? 0) + (p.byCategory[c.key] ?? 0);
    }
    return t;
  }, [ranked]);

  const coverage = data?.coverage;
  const jobPct = job && job.total ? Math.round((job.done / job.total) * 100) : 0;
  const etaMs = job?.running ? (job.total - job.done) * (job.avgMs ?? DEFAULT_SCRAPE_MS) : 0;
  const toScrape = force ? coverage?.expected ?? 0 : coverage?.missing ?? 0;
  const sortLabel = sortBy === "shifts" ? "Shifts" : CAT[sortBy].label + (share ? " %" : "");

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6" onPointerLeave={() => setTip(null)}>
      {/* Header */}
      <div className="mb-6 animate-fade-slide-up">
        <a href="/dashboard/admin" className="font-mono text-[12px] tracking-[0.15em] text-muted uppercase hover:text-ember">
          ← Admin
        </a>
        <h1 className="font-display text-4xl sm:text-5xl font-bold tracking-[0.1em] mt-1">
          TRUCK<span className="text-ember">{"//"}</span>HISTORY
        </h1>
        <p className="font-mono text-[13px] tracking-[0.15em] text-muted mt-1 uppercase">
          Who has ridden what — by station and platoon
        </p>
      </div>

      {message && (
        <div className="mb-4 p-3 bg-success/10 border border-success/20 text-success font-mono text-xs tracking-wider animate-fade-in">
          {message}
        </div>
      )}
      {error && (
        <div className="mb-4 p-3 bg-alert-red/10 border border-alert-red/20 text-alert-red font-mono text-xs tracking-wider">
          {error}
        </div>
      )}

      <div className="space-y-4">
        {/* Filters */}
        <div className="bg-surface border border-border animate-fade-slide-up">
          <div className="p-4 grid gap-4 sm:grid-cols-[auto_auto_1fr]">
            <div>
              <label className="block font-mono text-[11px] tracking-[0.2em] text-muted uppercase mb-2">Platoons</label>
              <div className="flex gap-1.5">
                {["1", "2", "3", "4"].map((p) => {
                  const on = platoons.includes(p);
                  return (
                    <button
                      key={p}
                      onClick={() => togglePlatoon(p)}
                      aria-pressed={on}
                      className="w-11 py-2 font-mono text-xs font-bold border transition-all"
                      style={{
                        borderColor: on ? `var(--platoon-${p})` : "var(--border)",
                        backgroundColor: on ? `color-mix(in srgb, var(--platoon-${p}) 18%, transparent)` : "transparent",
                        color: on ? `var(--platoon-${p})` : "var(--muted)",
                      }}
                    >
                      P{p}
                    </button>
                  );
                })}
              </div>
            </div>
            <div>
              <label className="block font-mono text-[11px] tracking-[0.2em] text-muted uppercase mb-2">Station</label>
              <select
                value={station}
                onChange={(e) => setStation(e.target.value)}
                className="px-3 py-2 bg-background border border-border font-mono text-xs text-foreground min-w-[140px]"
              >
                <option value="all">All stations</option>
                {STATIONS.map((s) => (
                  <option key={s} value={s}>Station {s}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-mono text-[11px] tracking-[0.2em] text-muted uppercase mb-2">Time Frame</label>
              <div className="flex flex-wrap gap-1.5 items-center">
                {PRESETS.map((p) => (
                  <button
                    key={p.key}
                    onClick={() => choosePreset(p.key)}
                    className={`px-3 py-2 font-mono text-[12px] tracking-wider uppercase border transition-all ${
                      preset === p.key ? "bg-ember/20 border-ember/50 text-ember" : "border-border text-muted hover:border-ember/40"
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
                {preset === "custom" && (
                  <div className="flex items-center gap-1.5">
                    <input
                      type="date"
                      value={range.from}
                      max={range.to}
                      onChange={(e) => e.target.value && setRange((r) => ({ ...r, from: e.target.value }))}
                      className="px-2 py-1.5 bg-background border border-border font-mono text-xs text-foreground"
                    />
                    <span className="text-muted text-xs">→</span>
                    <input
                      type="date"
                      value={range.to}
                      min={range.from}
                      max={today()}
                      onChange={(e) => e.target.value && setRange((r) => ({ ...r, to: e.target.value }))}
                      className="px-2 py-1.5 bg-background border border-border font-mono text-xs text-foreground"
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Data coverage + scrape */}
        {coverage && (
          <div className="bg-surface border border-border animate-fade-slide-up delay-100">
            <div className="px-4 py-3 border-b border-border bg-surface-raised/50 flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-display text-lg font-bold tracking-[0.15em] uppercase">Roster Data</h2>
              <div className="flex items-center gap-3">
                <label className="flex items-center gap-1.5 font-mono text-[11px] tracking-wider text-muted uppercase cursor-pointer">
                  <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} disabled={job?.running} />
                  Re-scrape saved
                </label>
                {job?.running ? (
                  <button
                    onClick={cancelScrape}
                    className="px-3 py-1.5 bg-alert-red/20 border border-alert-red/30 text-alert-red font-mono text-[12px] tracking-wider uppercase hover:bg-alert-red/30 transition-all"
                  >
                    Stop
                  </button>
                ) : (
                  <button
                    onClick={startScrape}
                    disabled={toScrape === 0}
                    className="px-3 py-1.5 bg-ember hover:bg-ember-glow text-white font-mono text-[12px] tracking-wider uppercase transition-all disabled:opacity-40"
                  >
                    Scrape {toScrape} Shift{toScrape === 1 ? "" : "s"}
                  </button>
                )}
              </div>
            </div>
            <div className="p-4">
              <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 mb-2">
                <p className="font-mono text-xs text-foreground">
                  <span className="font-display text-2xl font-bold text-ember mr-1">{coverage.cached}</span>
                  of {coverage.expected} on-shift days saved
                </p>
                {coverage.missing > 0 && !job?.running && (
                  <p className="font-mono text-[12px] text-amber">
                    {coverage.missing} missing · scraping takes {formatDuration(toScrape * DEFAULT_SCRAPE_MS)}
                  </p>
                )}
                {coverage.missing === 0 && <p className="font-mono text-[12px] text-success">Complete</p>}
              </div>
              <div className="h-2 bg-surface-overlay overflow-hidden" role="img" aria-label={`${coverage.cached} of ${coverage.expected} days saved`}>
                <div className="h-full bg-ember/70" style={{ width: `${coverage.expected ? (coverage.cached / coverage.expected) * 100 : 0}%` }} />
              </div>

              {job?.running && (
                <div className="mt-4 border border-border-subtle p-3">
                  <div className="flex flex-wrap justify-between gap-2 font-mono text-[12px] mb-2">
                    <span className="text-foreground">
                      Scraping {job.label} — {job.done}/{job.total}
                      {job.failed > 0 && <span className="text-alert-red ml-2">{job.failed} failed</span>}
                    </span>
                    <span className="text-muted">
                      {job.current} · {formatDuration(etaMs)} left
                    </span>
                  </div>
                  <div className="h-2 bg-surface-overlay overflow-hidden">
                    <div className="h-full bg-ember transition-all duration-500" style={{ width: `${jobPct}%` }} />
                  </div>
                  <p className="font-mono text-[11px] text-muted mt-2">
                    Runs on the server — you can leave this page. Results update when it finishes.
                  </p>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Leaderboard */}
        {data && (
          <div className="bg-surface border border-border animate-fade-slide-up delay-150">
            <div className="px-4 py-3 border-b border-border bg-surface-raised/50 flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-display text-lg font-bold tracking-[0.15em] uppercase">
                {data.station ? `Station ${data.station}` : "All Stations"} · PLT {data.platoons.join(", ")}
              </h2>
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-1.5 font-mono text-[11px] tracking-wider text-muted uppercase">
                  Min shifts
                  <input
                    type="number"
                    min={1}
                    value={minShifts}
                    onChange={(e) => setMinShifts(Math.max(1, parseInt(e.target.value) || 1))}
                    className="w-14 px-2 py-1 bg-background border border-border font-mono text-xs text-foreground"
                  />
                </label>
                <div className="flex border border-border">
                  {(["chart", "table"] as const).map((v) => (
                    <button
                      key={v}
                      onClick={() => setView(v)}
                      className={`px-2.5 py-1 font-mono text-[11px] tracking-wider uppercase ${
                        view === v ? "bg-surface-overlay text-foreground" : "text-muted"
                      }`}
                    >
                      {v}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Summary tiles */}
            <div className="p-4 grid grid-cols-2 sm:grid-cols-4 gap-4 border-b border-border-subtle">
              <div>
                <p className="font-display text-2xl font-bold text-ember">{ranked.length}</p>
                <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase mt-1">Staff</p>
              </div>
              <div>
                <p className="font-display text-2xl font-bold">{coverage?.cached ?? 0}</p>
                <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase mt-1">Shifts Counted</p>
              </div>
              <div className="col-span-2">
                <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase mb-1.5">Trucks</p>
                <div className="flex flex-wrap gap-1.5">
                  {data.trucks.slice(0, 8).map((t) => (
                    <span key={t.truck} className="inline-flex items-center gap-1.5 px-2 py-0.5 bg-surface-overlay font-mono text-[11px]">
                      <span className="w-2 h-2 rounded-sm" style={{ backgroundColor: CAT[t.category].color }} />
                      {t.truck}
                      <span className="text-muted">{t.count}</span>
                    </span>
                  ))}
                  {data.trucks.length === 0 && <span className="font-mono text-xs text-muted">—</span>}
                </div>
              </div>
            </div>

            {/* Rank by — doubles as the legend */}
            <div className="px-4 py-3 border-b border-border-subtle flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase mr-1">Rank by</span>
              <button
                onClick={() => setSortBy("shifts")}
                className={`px-2.5 py-1 font-mono text-[12px] border transition-all ${
                  sortBy === "shifts" ? "border-ember/60 bg-ember/15 text-foreground" : "border-border text-muted hover:border-ember/40"
                }`}
              >
                Total shifts
              </button>
              {categories.map((c) => (
                <button
                  key={c.key}
                  onClick={() => setSortBy(c.key)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 font-mono text-[12px] border transition-all ${
                    sortBy === c.key ? "border-ember/60 bg-ember/15 text-foreground" : "border-border text-muted hover:border-ember/40"
                  }`}
                >
                  <span className="w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: c.color }} />
                  {c.label}
                  <span className="text-muted">{categoryTotals[c.key] ?? 0}</span>
                </button>
              ))}
              <button
                onClick={() => setShare((s) => !s)}
                aria-pressed={share}
                className={`ml-auto px-2.5 py-1 font-mono text-[11px] tracking-wider uppercase border transition-all ${
                  share ? "border-ember/60 bg-ember/15 text-foreground" : "border-border text-muted"
                }`}
                title="Show each person's trucks as a share of their own shifts"
              >
                {share ? "Showing %" : "Showing count"}
              </button>
            </div>

            {loading && <div className="px-4 py-2 font-mono text-[11px] text-muted animate-pulse">Loading…</div>}

            {ranked.length === 0 ? (
              <div className="p-8 text-center">
                <p className="font-mono text-sm text-muted">
                  {coverage && coverage.cached === 0
                    ? "No roster data saved for this range yet — scrape it above."
                    : "Nobody matches these filters."}
                </p>
              </div>
            ) : view === "chart" ? (
              <>
                {/* Podium */}
                <div className="p-4 grid grid-cols-3 gap-2 sm:gap-3 border-b border-border-subtle">
                  {ranked.slice(0, 3).map(({ p, value }, i) => (
                    <div
                      key={p.name}
                      className={`p-3 border ${i === 0 ? "border-ember/60 bg-ember/10" : "border-border bg-surface-raised/40"}`}
                    >
                      <p className={`font-display text-3xl font-bold leading-none ${i === 0 ? "text-ember" : "text-muted"}`}>
                        #{i + 1}
                      </p>
                      <p className="font-body text-sm font-semibold mt-2 truncate" title={p.name}>{displayName(p.name)}</p>
                      <p className="font-mono text-[11px] text-muted truncate">{p.rank}</p>
                      <p className="font-display text-2xl font-bold mt-1">
                        {formatMetric(value, sortBy, share)}
                        <span className="font-mono text-[11px] text-muted ml-1.5 uppercase tracking-wider">{sortLabel}</span>
                      </p>
                    </div>
                  ))}
                </div>

                {/* Ranked bars */}
                <ol className="divide-y divide-border-subtle">
                  {ranked.map(({ p, value }, i) => {
                    const total = appearances(p);
                    const isOpen = expanded === p.name;
                    return (
                      <li key={p.name}>
                        <button
                          onClick={() => setExpanded(isOpen ? null : p.name)}
                          aria-expanded={isOpen}
                          className="w-full px-4 py-2.5 grid grid-cols-[2rem_minmax(0,9rem)_1fr_3.5rem] sm:grid-cols-[2.5rem_14rem_1fr_4rem] items-center gap-3 text-left hover:bg-surface-raised/50 transition-colors"
                        >
                          <span className={`font-display text-xl font-bold ${i < 3 ? "text-ember" : "text-muted"}`}>{i + 1}</span>
                          <span className="min-w-0">
                            <span className="block font-body text-sm truncate">{displayName(p.name)}</span>
                            <span className="flex items-center gap-1.5 font-mono text-[11px] text-muted truncate">
                              {p.platoons.map((pl) => (
                                <span key={pl} style={{ color: `var(--platoon-${pl})` }}>P{pl}</span>
                              ))}
                              <span className="truncate">{p.shifts} shifts</span>
                            </span>
                          </span>
                          <span className="flex h-5 gap-[2px]" style={{ width: share ? "100%" : `${(total / maxAppearances) * 100}%` }}>
                            {categories.map((c, ci) => {
                              const n = p.byCategory[c.key] ?? 0;
                              if (!n) return null;
                              const pct = Math.round((n / total) * 100);
                              const last = categories.slice(ci + 1).every((cc) => !(p.byCategory[cc.key] ?? 0));
                              return (
                                <span
                                  key={c.key}
                                  className={`h-full flex items-center justify-center overflow-hidden ${last ? "rounded-r-[4px]" : ""}`}
                                  style={{ flexGrow: n, flexBasis: 0, backgroundColor: c.color, opacity: sortBy === "shifts" || sortBy === c.key ? 1 : 0.55 }}
                                  onPointerMove={(e) =>
                                    setTip({ x: e.clientX, y: e.clientY, title: `${displayName(p.name)} — ${c.label}`, body: `${n} of ${total} (${pct}%)` })
                                  }
                                  onPointerLeave={() => setTip(null)}
                                >
                                  {n / maxAppearances > 0.06 || (share && pct >= 10) ? (
                                    <span className="font-mono text-[10px] font-bold text-white/90 px-1">{share ? `${pct}%` : n}</span>
                                  ) : null}
                                </span>
                              );
                            })}
                          </span>
                          <span className="font-display text-xl font-bold text-right">{formatMetric(value, sortBy, share)}</span>
                        </button>

                        {isOpen && (
                          <div className="px-4 pb-3 sm:pl-[4.25rem]">
                            <p className="font-mono text-[11px] text-muted mb-2">
                              {p.rank} · {p.firstDate} → {p.lastDate}
                            </p>
                            <div className="grid sm:grid-cols-2 gap-x-6 gap-y-1">
                              {Object.entries(p.byTruck)
                                .sort((a, b) => b[1] - a[1])
                                .map(([truck, n]) => {
                                  const cat = data.trucks.find((t) => t.truck === truck)?.category ?? "other";
                                  return (
                                    <div key={truck} className="grid grid-cols-[7rem_1fr_3rem] items-center gap-2">
                                      <span className="font-mono text-[12px] truncate">{truck}</span>
                                      <span className="h-2 bg-surface-overlay">
                                        <span className="block h-full rounded-r-[4px]" style={{ width: `${(n / total) * 100}%`, backgroundColor: CAT[cat].color }} />
                                      </span>
                                      <span className="font-mono text-[12px] text-right">{n}</span>
                                    </div>
                                  );
                                })}
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ol>
              </>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full font-mono text-[12px]">
                  <thead>
                    <tr className="text-muted uppercase tracking-wider text-[11px] border-b border-border-subtle">
                      <th className="text-left px-4 py-2 font-normal">#</th>
                      <th className="text-left px-2 py-2 font-normal">Name</th>
                      <th className="text-left px-2 py-2 font-normal">Plt</th>
                      <th className="text-right px-2 py-2 font-normal">Shifts</th>
                      {categories.map((c) => (
                        <th key={c.key} className="text-right px-2 py-2 font-normal">{c.label}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle">
                    {ranked.map(({ p }, i) => {
                      const total = appearances(p);
                      return (
                        <tr key={p.name} className="hover:bg-surface-raised/50">
                          <td className="px-4 py-1.5 text-muted">{i + 1}</td>
                          <td className="px-2 py-1.5 whitespace-nowrap">{p.name}</td>
                          <td className="px-2 py-1.5">{p.platoons.join(",")}</td>
                          <td className="px-2 py-1.5 text-right">{p.shifts}</td>
                          {categories.map((c) => {
                            const n = p.byCategory[c.key] ?? 0;
                            return (
                              <td key={c.key} className={`px-2 py-1.5 text-right ${n ? "" : "text-muted/40"}`}>
                                {share ? (total ? `${Math.round((n / total) * 100)}%` : "0%") : n}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <p className="px-4 py-3 border-t border-border-subtle font-mono text-[11px] text-muted">
              Counts on-shift days only. People booked off (vacation, sick, trade not working, lieu, special assignment) aren&apos;t counted.
              Raise &ldquo;min shifts&rdquo; to hide fill-ins from other stations.
            </p>
          </div>
        )}
      </div>

      {tip && (
        <div
          className="fixed z-50 pointer-events-none px-2.5 py-1.5 bg-surface-raised border border-border shadow-lg"
          style={{ left: tip.x + 12, top: tip.y + 12 }}
        >
          <p className="font-mono text-[11px] text-foreground">{tip.title}</p>
          <p className="font-mono text-[11px] text-muted">{tip.body}</p>
        </div>
      )}
    </div>
  );
}
