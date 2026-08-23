"use client";

import { useState, useMemo, useRef } from "react";
import { niceTicks, axisMax } from "./scale";

export interface LineSeries {
  key: string;
  label: string;
  color: string;
  /** Prior-year baselines render dashed and recessive. */
  dashed?: boolean;
}

export interface LineChartProps {
  data: Record<string, string | number | null>[];
  xKey: string;
  series: LineSeries[];
  height?: number;
  yLabel?: string;
  /** Formats the tooltip value. Defaults to a plain integer. */
  formatValue?: (n: number) => string;
}

const PAD = { top: 16, right: 14, bottom: 28, left: 40 };

export default function TrendLineChart({
  data,
  xKey,
  series,
  height = 220,
  yLabel,
  formatValue = (n) => String(n),
}: LineChartProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  // Fixed internal coordinate system; the SVG scales to its container via viewBox.
  const W = 640;
  const H = height;
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;

  const { maxY, ticks } = useMemo(() => {
    let m = 0;
    for (const row of data) {
      for (const s of series) {
        const v = row[s.key];
        if (typeof v === "number" && v > m) m = v;
      }
    }
    const t = niceTicks(m || 1);
    return { maxY: axisMax(t), ticks: t };
  }, [data, series]);

  const x = (i: number) =>
    data.length <= 1 ? PAD.left + plotW / 2 : PAD.left + (i / (data.length - 1)) * plotW;
  const y = (v: number) => PAD.top + plotH - (v / maxY) * plotH;

  // Breaks the path at gaps so a missing month is a hole, not a straight line through it —
  // interpolating across missing data would invent a trend that isn't in the data.
  const buildPath = (key: string) => {
    const segs: string[] = [];
    let open = false;
    data.forEach((row, i) => {
      const v = row[key];
      if (typeof v === "number") {
        segs.push(`${open ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`);
        open = true;
      } else {
        open = false;
      }
    });
    return segs.join(" ");
  };

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const rel = ((e.clientX - rect.left) / rect.width) * W;
    if (rel < PAD.left - 12 || rel > W - PAD.right + 12) return setHoverIdx(null);
    const frac = (rel - PAD.left) / plotW;
    const idx = Math.max(0, Math.min(data.length - 1, Math.round(frac * (data.length - 1))));
    setHoverIdx(idx);
  };

  const hovered = hoverIdx !== null ? data[hoverIdx] : null;
  const tooltipLeftPct = hoverIdx !== null ? (x(hoverIdx) / W) * 100 : 0;

  return (
    // min-width keeps axis labels legible on a phone: the chart scrolls inside its
    // overflow-x-auto parent instead of shrinking 12 month labels into a smear.
    <div className="relative w-full min-w-[560px]" ref={wrapRef}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-auto touch-none"
        role="img"
        aria-label={`Line chart: ${series.map((s) => s.label).join(" versus ")}`}
        onPointerMove={onMove}
        onPointerLeave={() => setHoverIdx(null)}
      >
        {/* Grid — recessive, behind everything */}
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

        {/* X labels — every other one on narrow sets to avoid collisions */}
        {data.map((row, i) => (
          <text
            key={i}
            x={x(i)}
            y={H - 8}
            textAnchor="middle"
            className="font-mono"
            fontSize={11}
            fill={hoverIdx === i ? "var(--foreground)" : "var(--muted)"}
          >
            {String(row[xKey])}
          </text>
        ))}

        {/* Crosshair */}
        {hoverIdx !== null && (
          <line
            x1={x(hoverIdx)}
            x2={x(hoverIdx)}
            y1={PAD.top}
            y2={PAD.top + plotH}
            stroke="var(--border)"
            strokeWidth={1}
          />
        )}

        {/* Series — prior year first so the current year draws on top */}
        {[...series].reverse().map((s) => (
          <path
            key={s.key}
            d={buildPath(s.key)}
            fill="none"
            stroke={s.color}
            strokeWidth={2}
            strokeDasharray={s.dashed ? "5 4" : undefined}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}

        {/* Hover markers — 2px surface ring so overlapping points stay separable */}
        {hoverIdx !== null &&
          series.map((s) => {
            const v = data[hoverIdx][s.key];
            if (typeof v !== "number") return null;
            return (
              <circle
                key={s.key}
                cx={x(hoverIdx)}
                cy={y(v)}
                r={4.5}
                fill={s.color}
                stroke="var(--surface)"
                strokeWidth={2}
              />
            );
          })}

        {yLabel && (
          <text
            x={PAD.left - 8}
            y={PAD.top - 5}
            textAnchor="end"
            className="font-mono"
            fontSize={10}
            fill="var(--muted)"
          >
            {yLabel}
          </text>
        )}
      </svg>

      {/* Tooltip */}
      {hovered && (
        <div
          className="pointer-events-none absolute top-0 z-10 bg-surface-overlay border border-border px-2.5 py-2 shadow-lg"
          style={{
            left: `${tooltipLeftPct}%`,
            transform: `translateX(${tooltipLeftPct > 65 ? "-105%" : "10px"})`,
          }}
        >
          <p className="font-mono text-[11px] tracking-wider text-muted uppercase mb-1">
            {String(hovered[xKey])}
          </p>
          {series.map((s) => (
            <div key={s.key} className="flex items-center gap-2 whitespace-nowrap">
              <span className="w-2 h-2 shrink-0" style={{ backgroundColor: s.color }} />
              <span className="font-mono text-[11px] text-muted">{s.label}</span>
              <span className="font-mono text-[12px] text-foreground font-bold ml-auto">
                {typeof hovered[s.key] === "number"
                  ? formatValue(hovered[s.key] as number)
                  : "—"}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Legend — always present for 2+ series, so identity is never colour-alone */}
      {series.length > 1 && (
        <div className="flex items-center gap-4 mt-2 pl-10">
          {series.map((s) => (
            <div key={s.key} className="flex items-center gap-1.5">
              <svg width={16} height={8} aria-hidden="true">
                <line
                  x1={0}
                  x2={16}
                  y1={4}
                  y2={4}
                  stroke={s.color}
                  strokeWidth={2}
                  strokeDasharray={s.dashed ? "4 3" : undefined}
                />
              </svg>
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
