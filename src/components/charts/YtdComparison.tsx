"use client";

import { useEffect, useState } from "react";
import TrendLineChart from "./TrendLineChart";
import GroupedBarChart from "./GroupedBarChart";

interface YearPair {
  current: number;
  prior: number;
  deltaPct?: number | null;
}

interface AnalyticsData {
  asOf: string;
  currentYear: number;
  priorYear: number;
  windowLabel: string;
  totals: YearPair & { deltaPct: number | null };
  monthly: { month: number; label: string; current: number; prior: number }[];
  needed: ({ platoon: string } & YearPair)[];
  received: ({ platoon: string } & YearPair)[];
  byShift: { day: YearPair; night: YearPair };
  byCode: ({ code: string } & YearPair)[];
  codeMonthly: ({ month: number; label: string } & Record<string, number>)[];
  codes: string[];
  coverage: {
    current: { daysWithData: number; daysInWindow: number };
    prior: { daysWithData: number; daysInWindow: number };
  };
}

// Validated against the dark surface (#0c1015) with the dataviz palette checker.
// Current year carries the brand accent; prior year is a recessive gray baseline —
// deliberately low-chroma, because it is a reference line rather than a peer series.
const C_CURRENT = "var(--ember)";
const C_PRIOR = "var(--muted)";
// OTWP/OTNP: ember + blue passes every check (CVD ΔE 30.1).
const CODE_COLORS: Record<string, string> = {
  OTWP: "var(--ember)",
  OTNP: "var(--platoon-3)",
};

function Delta({ pct }: { pct: number | null | undefined }) {
  if (pct === null || pct === undefined) {
    return <span className="font-mono text-[12px] text-muted">—</span>;
  }
  const up = pct > 0;
  const flat = pct === 0;
  return (
    <span
      className={`font-mono text-[12px] font-bold ${
        flat ? "text-muted" : up ? "text-ember" : "text-success"
      }`}
    >
      {up ? "▲" : flat ? "" : "▼"} {up ? "+" : ""}
      {pct}%
    </span>
  );
}

export default function YtdComparison() {
  const [data, setData] = useState<AnalyticsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    fetch("/api/overtime/analytics")
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then(setData)
      .catch(() => setFailed(true))
      .finally(() => setLoading(false));
  }, []);

  if (loading) {
    return (
      <div className="bg-surface border border-border p-5">
        <div className="h-4 w-40 bg-surface-raised animate-pulse mb-4" />
        <div className="h-48 bg-surface-raised animate-pulse" />
      </div>
    );
  }

  if (failed || !data) {
    return (
      <div className="bg-surface border border-border p-5">
        <p className="font-mono text-sm text-muted">Failed to load YTD comparison.</p>
      </div>
    );
  }

  const { coverage, currentYear, priorYear } = data;
  const pctCov = (c: { daysWithData: number; daysInWindow: number }) =>
    c.daysInWindow === 0 ? 0 : Math.round((c.daysWithData / c.daysInWindow) * 100);
  const curCov = pctCov(coverage.current);
  const priCov = pctCov(coverage.prior);
  // Below this, a gap in the backfill would masquerade as a real change in overtime.
  const incomplete = curCov < 90 || priCov < 90;

  const monthly = data.monthly.map((m) => ({
    label: m.label,
    // Future months have no data yet — null so the line stops rather than dropping to zero.
    current: m.current === 0 && m.month > new Date(data.asOf).getMonth() + 1 ? null : m.current,
    prior: m.prior,
  }));

  const yearSeries = [
    { key: "current", label: String(currentYear), color: C_CURRENT },
    { key: "prior", label: String(priorYear), color: C_PRIOR, dashed: true },
  ];

  return (
    <div className="space-y-4">
      {/* Headline */}
      <div className="bg-surface border border-border p-5 animate-fade-slide-up">
        <div className="flex items-baseline justify-between flex-wrap gap-2 mb-4">
          <h2 className="font-display text-lg font-bold tracking-[0.15em] uppercase">
            YTD Call-Ins — {currentYear} vs {priorYear}
          </h2>
          <span className="font-mono text-[11px] tracking-wider text-muted uppercase">
            {data.windowLabel} · both years
          </span>
        </div>

        {incomplete && (
          <div className="mb-4 px-3 py-2 border border-amber/30 bg-amber/5">
            <p className="font-mono text-[12px] text-amber">
              INCOMPLETE DATA — {currentYear}: {curCov}% of days · {priorYear}: {priCov}% of days
            </p>
            <p className="font-mono text-[11px] text-muted mt-1">
              Differences below may reflect missing scrapes rather than real change. Run the
              historical backfill to fill the gaps.
            </p>
          </div>
        )}

        <div className="grid grid-cols-3 gap-3">
          <div className="p-3 border border-border-subtle">
            <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase mb-1">
              {priorYear}
            </p>
            <p className="font-display text-3xl font-bold text-muted">{data.totals.prior}</p>
          </div>
          <div className="p-3 border border-border-subtle">
            <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase mb-1">
              {currentYear}
            </p>
            <p className="font-display text-3xl font-bold text-ember">{data.totals.current}</p>
          </div>
          <div className="p-3 border border-border-subtle">
            <p className="font-mono text-[11px] tracking-[0.2em] text-muted uppercase mb-1">
              Change
            </p>
            <p className="font-display text-3xl font-bold">
              <Delta pct={data.totals.deltaPct} />
            </p>
          </div>
        </div>
      </div>

      {/* Monthly trend */}
      <div className="bg-surface border border-border p-5 animate-fade-slide-up delay-75">
        <h2 className="font-display text-lg font-bold tracking-[0.15em] uppercase mb-1">
          Monthly Trend
        </h2>
        <p className="font-mono text-[11px] tracking-wider text-muted uppercase mb-4">
          Total OT call-ins per month
        </p>
        <div className="overflow-x-auto">
          <TrendLineChart data={monthly} xKey="label" series={yearSeries} height={230} />
        </div>
      </div>

      {/* Needed vs received */}
      <div className="bg-surface border border-border p-5 animate-fade-slide-up delay-150">
        <h2 className="font-display text-lg font-bold tracking-[0.15em] uppercase mb-1">
          Call-Ins Needed — By Platoon
        </h2>
        <p className="font-mono text-[11px] tracking-wider text-muted uppercase mb-4">
          Holes each platoon had to fill on its own shifts
        </p>
        <div className="overflow-x-auto">
          <GroupedBarChart
            data={data.needed.map((n) => ({
              label: `PLT-${n.platoon}`,
              platoon: n.platoon,
              current: n.current,
              prior: n.prior,
            }))}
            xKey="label"
            series={yearSeries}
            height={200}
            categoryColor={(row) => `var(--platoon-${row.platoon})`}
          />
        </div>
      </div>

      <div className="bg-surface border border-border p-5 animate-fade-slide-up delay-200">
        <h2 className="font-display text-lg font-bold tracking-[0.15em] uppercase mb-1">
          OT Received — By Platoon
        </h2>
        <p className="font-mono text-[11px] tracking-wider text-muted uppercase mb-4">
          Shifts each platoon picked up on its days off
        </p>
        <div className="overflow-x-auto">
          <GroupedBarChart
            data={data.received.map((n) => ({
              label: `PLT-${n.platoon}`,
              platoon: n.platoon,
              current: n.current,
              prior: n.prior,
            }))}
            xKey="label"
            series={yearSeries}
            height={200}
            categoryColor={(row) => `var(--platoon-${row.platoon})`}
          />
        </div>
      </div>

      {/* Code split */}
      <div className="bg-surface border border-border p-5 animate-fade-slide-up delay-300">
        <h2 className="font-display text-lg font-bold tracking-[0.15em] uppercase mb-1">
          By Code — {currentYear}
        </h2>
        <p className="font-mono text-[11px] tracking-wider text-muted uppercase mb-4">
          OTWP vs OTNP per month
        </p>
        <div className="overflow-x-auto">
          <GroupedBarChart
            data={data.codeMonthly}
            xKey="label"
            series={data.codes.map((c) => ({
              key: c,
              label: c,
              color: CODE_COLORS[c] || "var(--muted)",
            }))}
            mode="stacked"
            height={200}
          />
        </div>
        <div className="grid grid-cols-2 gap-3 mt-4">
          {data.byCode.map((c) => (
            <div key={c.code} className="p-3 border border-border-subtle">
              <div className="flex items-center gap-2 mb-1">
                <span
                  className="w-2.5 h-2.5"
                  style={{ backgroundColor: CODE_COLORS[c.code] || "var(--muted)" }}
                />
                <span className="font-mono text-[12px] tracking-wider uppercase">{c.code}</span>
              </div>
              <p className="font-display text-2xl font-bold text-foreground">{c.current}</p>
              <p className="font-mono text-[11px] text-muted mt-1">
                {priorYear}: {c.prior} <Delta pct={c.deltaPct} />
              </p>
            </div>
          ))}
        </div>
      </div>

      {/* Day vs night */}
      <div className="bg-surface border border-border p-5 animate-fade-slide-up delay-400">
        <h2 className="font-display text-lg font-bold tracking-[0.15em] uppercase mb-4">
          Day vs Night
        </h2>
        <div className="grid grid-cols-2 gap-3">
          {(["day", "night"] as const).map((s) => (
            <div key={s} className="p-3 border border-border-subtle">
              <p
                className={`font-mono text-[12px] tracking-wider uppercase mb-1 ${
                  s === "day" ? "text-amber" : "text-platoon-3"
                }`}
              >
                {s}
              </p>
              <p className="font-display text-2xl font-bold text-foreground">
                {data.byShift[s].current}
              </p>
              <p className="font-mono text-[11px] text-muted mt-1">
                {priorYear}: {data.byShift[s].prior} <Delta pct={data.byShift[s].deltaPct} />
              </p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
