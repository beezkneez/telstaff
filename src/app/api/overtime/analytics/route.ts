import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { canBeCalledIn } from "@/lib/rotation";
import { OT_CODES } from "@/lib/types";

const MONTH_LABELS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const PLATOONS = ["1", "2", "3", "4"];

export interface YearPair {
  current: number;
  prior: number;
}

/**
 * YTD overtime comparison — current year vs prior year, over the SAME calendar window.
 *
 * Two sides to every call-in, and they are different platoons:
 *   NEEDED   — the on-shift platoon that was short. Scraped directly; it is `row.platoon`.
 *   RECEIVED — the off-duty platoon whose members took the OT. Derived from the rotation:
 *              the platoon in the middle 4 days of its 6-off. Exactly one platoon is
 *              eligible on any given date, so this attribution is exact, not an estimate.
 */
export async function GET(req: Request) {
  const session = await getServerSession(authOptions);
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);

  // "Today" in Edmonton local time so a UTC rollover near midnight can't shift the window.
  const todayStr =
    searchParams.get("asOf") ||
    new Date().toLocaleDateString("en-CA", { timeZone: "America/Edmonton" });
  const [yStr, mStr, dStr] = todayStr.split("-");
  const currentYear = parseInt(yStr, 10);
  const priorYear = currentYear - 1;

  // Compare equivalent periods: Jan 1 -> today's month/day in BOTH years. Comparing a full
  // prior year against a partial current year would manufacture a large fake decline.
  const windowEnd = `${mStr}-${dStr}`;
  const range = (year: number) => ({
    gte: new Date(`${year}-01-01T00:00:00Z`),
    lte: new Date(`${year}-${windowEnd}T00:00:00Z`),
  });

  const rows = await prisma.oTWPCache.findMany({
    where: {
      OR: [{ date: range(currentYear) }, { date: range(priorYear) }],
    },
    select: { date: true, platoon: true, shift: true, code: true, count: true },
  });

  const zero = (): YearPair => ({ current: 0, prior: 0 });
  const bump = (t: YearPair, year: number, n: number) => {
    if (year === currentYear) t.current += n;
    else if (year === priorYear) t.prior += n;
  };

  const totals = zero();
  const monthly = MONTH_LABELS.map((label, i) => ({ month: i + 1, label, ...zero() }));
  const needed: Record<string, YearPair> = Object.fromEntries(PLATOONS.map((p) => [p, zero()]));
  const received: Record<string, YearPair> = Object.fromEntries(PLATOONS.map((p) => [p, zero()]));
  const byShift = { day: zero(), night: zero() };
  const byCode: Record<string, YearPair> = Object.fromEntries(OT_CODES.map((c) => [c, zero()]));
  // Per-code monthly, current year only — there was no prior year of OTNP to compare against.
  const codeMonthly = MONTH_LABELS.map((label, i) => ({
    month: i + 1,
    label,
    ...Object.fromEntries(OT_CODES.map((c) => [c, 0])),
  })) as ({ month: number; label: string } & Record<string, number>)[];

  // Distinct dates carrying data, so the UI can say "this year is incomplete" rather than
  // letting a gap in the backfill read as a real drop in overtime.
  const datesSeen = { current: new Set<string>(), prior: new Set<string>() };

  for (const r of rows) {
    const dateStr = r.date.toISOString().split("T")[0];
    const year = parseInt(dateStr.slice(0, 4), 10);
    const monthIdx = parseInt(dateStr.slice(5, 7), 10) - 1;
    const n = r.count;

    bump(totals, year, n);
    bump(monthly[monthIdx], year, n);
    if (r.shift === "day" || r.shift === "night") bump(byShift[r.shift], year, n);
    if (byCode[r.code]) bump(byCode[r.code], year, n);

    // NEEDED — the on-shift platoon carrying the hole.
    if (needed[r.platoon]) bump(needed[r.platoon], year, n);

    // RECEIVED — the single platoon in its call-in window on this date.
    const eligible = PLATOONS.filter((p) => canBeCalledIn(dateStr, p));
    for (const p of eligible) {
      if (received[p]) bump(received[p], year, n / eligible.length);
    }

    if (year === currentYear) {
      datesSeen.current.add(dateStr);
      if (codeMonthly[monthIdx][r.code] !== undefined) codeMonthly[monthIdx][r.code] += n;
    } else if (year === priorYear) {
      datesSeen.prior.add(dateStr);
    }
  }

  const pct = (t: YearPair) =>
    t.prior === 0 ? null : Math.round(((t.current - t.prior) / t.prior) * 1000) / 10;

  const round = (t: YearPair): YearPair => ({
    current: Math.round(t.current),
    prior: Math.round(t.prior),
  });

  // How many days SHOULD have data, so the client can show a coverage bar honestly.
  const daysInWindow = (year: number) =>
    Math.round(
      (new Date(`${year}-${windowEnd}T00:00:00Z`).getTime() -
        new Date(`${year}-01-01T00:00:00Z`).getTime()) /
        86400000
    ) + 1;

  return NextResponse.json({
    asOf: todayStr,
    currentYear,
    priorYear,
    windowLabel: `Jan 1 – ${MONTH_LABELS[parseInt(mStr, 10) - 1]} ${parseInt(dStr, 10)}`,
    totals: { ...round(totals), deltaPct: pct(totals) },
    monthly: monthly.map((m) => ({ ...m, ...round(m) })),
    needed: PLATOONS.map((p) => ({ platoon: p, ...round(needed[p]), deltaPct: pct(needed[p]) })),
    received: PLATOONS.map((p) => ({ platoon: p, ...round(received[p]), deltaPct: pct(received[p]) })),
    byShift: {
      day: { ...round(byShift.day), deltaPct: pct(byShift.day) },
      night: { ...round(byShift.night), deltaPct: pct(byShift.night) },
    },
    byCode: OT_CODES.map((c) => ({ code: c, ...round(byCode[c]), deltaPct: pct(byCode[c]) })),
    codeMonthly,
    codes: [...OT_CODES],
    coverage: {
      current: { daysWithData: datesSeen.current.size, daysInWindow: daysInWindow(currentYear) },
      prior: { daysWithData: datesSeen.prior.size, daysInWindow: daysInWindow(priorYear) },
    },
  });
}
