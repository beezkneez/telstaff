"use client";

import { useState, useMemo } from "react";
import { niceTicks, axisMax } from "./scale";

export interface BarSeries {
  key: string;
  label: string;
  color: string;
}

export interface GroupedBarChartProps {
  data: Record<string, string | number | null>[];
  xKey: string;
  series: BarSeries[];
  height?: number;
  /** "grouped" puts bars side by side; "stacked" stacks them in one column. */
  mode?: "grouped" | "stacked";
  formatValue?: (n: number) => string;
  /** Optional per-row accent, e.g. platoon colour on the category label. */
  categoryColor?: (row: Record<string, string | number | null>) => string | undefined;
}

const PAD = { top: 16, right: 14, bottom: 30, left: 40 };
const GAP = 2; // surface gap between adjacent bars, per mark spec

export default function GroupedBarChart({
  data,
  xKey,
  series,
  height = 220,
  mode = "grouped",
  formatValue = (n) => String(n),
  categoryColor,
}: GroupedBarChartProps) {
  const [hover, setHover] = useState<{ row: number; key: string } | null>(null);

  const W = 640;
  const H = height;
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;

  const { maxY, ticks } = useMemo(() => {
    let m = 0;
    for (const row of data) {
      if (mode === "stacked") {
        const sum = series.reduce(
          (s, ser) => s + (typeof row[ser.key] === "number" ? (row[ser.key] as number) : 0),
          0
        );
        if (sum > m) m = sum;
      } else {
        for (const ser of series) {
          const v = row[ser.key];
          if (typeof v === "number" && v > m) m = v;
        }
      }
    }
    const t = niceTicks(m || 1);
    return { maxY: axisMax(t), ticks: t };
  }, [data, series, mode]);

  const bandW = plotW / Math.max(1, data.length);
  const groupW = bandW * 0.68;
  const barW =
    mode === "stacked" ? groupW : Math.max(2, (groupW - GAP * (series.length - 1)) / series.length);
  const y = (v: number) => PAD.top + plotH - (v / maxY) * plotH;
  const bandX = (i: number) => PAD.left + i * bandW + (bandW - groupW) / 2;

  const hoveredRow = hover ? data[hover.row] : null;

  return (
    // See TrendLineChart: scroll rather than shrink on narrow viewports.
    <div className="relative w-full min-w-[560px]">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-auto"
        role="img"
        aria-label={`Bar chart: ${series.map((s) => s.label).join(" versus ")}`}
        onPointerLeave={() => setHover(null)}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line
              x1={PAD.left}
              x2={W - PAD.right}
              y1={y(t)}
              y2={y(t)}
              stroke="var(--border-subtle)"
              strokeWidth={1}
            />
            <text
              x={PAD.left - 8}
              y={y(t) + 4}
              textAnchor="end"
              className="font-mono"
              fontSize={11}
              fill="var(--muted)"
            >
              {t}
            </text>
          </g>
        ))}

        {data.map((row, i) => {
          let stackTop = 0;
          return (
            <g key={i}>
              {series.map((s, si) => {
                const raw = row[s.key];
                const v = typeof raw === "number" ? raw : 0;
                const isHover = hover?.row === i && hover?.key === s.key;

                let bx: number;
                let by: number;
                let bh: number;
                if (mode === "stacked") {
                  bx = bandX(i);
                  bh = Math.max(0, (v / maxY) * plotH - (si > 0 ? GAP : 0));
                  by = y(stackTop + v) + (si > 0 ? GAP : 0);
                  stackTop += v;
                } else {
                  bx = bandX(i) + si * (barW + GAP);
                  bh = Math.max(0, (v / maxY) * plotH);
                  by = y(v);
                }

                if (v === 0) return null;
                // Rounded top only — the data end is rounded, the baseline stays anchored.
                const r = Math.min(4, barW / 2, bh);
                return (
                  <path
                    key={s.key}
                    d={`M${bx},${by + bh} L${bx},${by + r} Q${bx},${by} ${bx + r},${by} L${bx + barW - r},${by} Q${bx + barW},${by} ${bx + barW},${by + r} L${bx + barW},${by + bh} Z`}
                    fill={s.color}
                    opacity={hover && !isHover ? 0.55 : 1}
                    onPointerEnter={() => setHover({ row: i, key: s.key })}
                    style={{ cursor: "pointer" }}
                  />
                );
              })}

              <text
                x={bandX(i) + groupW / 2}
                y={H - 10}
                textAnchor="middle"
                className="font-mono"
                fontSize={11}
                fill={
                  hover?.row === i
                    ? "var(--foreground)"
                    : categoryColor?.(row) || "var(--muted)"
                }
              >
                {String(row[xKey])}
              </text>
            </g>
          );
        })}
      </svg>

      {hover && hoveredRow && (
        <div
          className="pointer-events-none absolute top-0 z-10 bg-surface-overlay border border-border px-2.5 py-2 shadow-lg"
          style={{
            left: `${((bandX(hover.row) + groupW / 2) / W) * 100}%`,
            transform: `translateX(${bandX(hover.row) / W > 0.65 ? "-105%" : "10px"})`,
          }}
        >
          <p className="font-mono text-[11px] tracking-wider text-muted uppercase mb-1">
            {String(hoveredRow[xKey])}
          </p>
          {series.map((s) => (
            <div key={s.key} className="flex items-center gap-2 whitespace-nowrap">
              <span className="w-2 h-2 shrink-0" style={{ backgroundColor: s.color }} />
              <span className="font-mono text-[11px] text-muted">{s.label}</span>
              <span className="font-mono text-[12px] text-foreground font-bold ml-auto">
                {typeof hoveredRow[s.key] === "number"
                  ? formatValue(hoveredRow[s.key] as number)
                  : "—"}
              </span>
            </div>
          ))}
        </div>
      )}

      {series.length > 1 && (
        <div className="flex items-center gap-4 mt-2 pl-10">
          {series.map((s) => (
            <div key={s.key} className="flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 shrink-0" style={{ backgroundColor: s.color }} />
              <span className="font-mono text-[11px] tracking-wider text-muted uppercase">
                {s.label}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
