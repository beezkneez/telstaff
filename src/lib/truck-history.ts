// Truck-history leaderboard: who has ridden which truck at a station, built from the
// roster snapshots already saved in StaffingCache, plus a background job that scrapes
// any on-shift days that are missing.

import { prisma } from "./prisma";
import { isOnShift } from "./rotation";
import {
  categoryForType,
  type TruckCategory,
  type TruckHistoryJobStatus,
  type TruckHistoryPerson,
} from "./truck-categories";

export const ALL_PLATOONS = ["1", "2", "3", "4"];

export function todayEdmonton(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Edmonton" });
}

function addDays(date: string, n: number): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const toDbDate = (date: string) => new Date(date + "T00:00:00Z");
const fromDbDate = (d: Date) => d.toISOString().slice(0, 10);

// Every (platoon, date) in the range where that platoon was actually working. Rosters
// for off days are ignored — the platoon wasn't riding trucks then.
export function onShiftDays(platoons: string[], from: string, to: string) {
  const out: { platoon: string; date: string }[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    for (const platoon of platoons) {
      if (isOnShift(d, platoon)) out.push({ platoon, date: d });
    }
  }
  return out;
}

// Which on-shift days have no *final* saved roster yet. The nightly job saves rosters up to
// 16 days ahead, so a row scraped before its date is a forecast, not who actually rode.
// Those count as missing until a scrape from on/after the shift replaces them. When a
// station is given, a day only counts as saved if that station's row exists.
export async function findMissingDays(
  platoons: string[],
  from: string,
  to: string,
  station: number | null = null
) {
  const expected = onShiftDays(platoons, from, to);
  const saved = await prisma.staffingCache.groupBy({
    by: ["date", "platoon"],
    where: {
      platoon: { in: platoons },
      date: { gte: toDbDate(from), lte: toDbDate(to) },
      ...(station != null ? { station } : {}),
    },
    _max: { scrapedAt: true },
  });
  const today = todayEdmonton();
  const HOUR = 3600_000;
  const have = new Set(
    saved
      .filter((s) => {
        const d = fromDbDate(s.date);
        // past dates: scraped after that date ended (~Edmonton midnight = 00:00Z + 31h);
        // today/future: scraped on the day itself (~00:00Z + 7h)
        const cutoff = s.date.getTime() + (d < today ? 31 : 7) * HOUR;
        const at = s._max.scrapedAt;
        return at != null && at.getTime() >= cutoff;
      })
      .map((s) => `${s.platoon}:${fromDbDate(s.date)}`)
  );
  const missing = expected.filter((e) => !have.has(`${e.platoon}:${e.date}`));
  return { expected, missing };
}

// Same rules as the headcount fallback in staffing-calc: people booked off are still
// listed under a truck in Telestaff but weren't riding it.
function isOffStatus(status: string): boolean {
  const st = (status || "").toLowerCase().trim();
  if (st === "tw" || st === "twu" || st === "24tw") return false;
  if (st.includes("rel supp") || st.includes("rel support")) return false;
  return (
    st.includes("tnw") || st.includes("vac") || st.includes("lieuo") ||
    st.includes("sick") || st.includes(".sa") || st.includes("sur")
  );
}

interface CachedStation {
  trucks?: { truck?: string; type?: string; crew?: { name?: string; rank?: string; status?: string }[] }[];
}

export async function aggregateTruckHistory(opts: {
  platoons: string[];
  station: number | null; // null = every station
  from: string;
  to: string;
}) {
  const { platoons, station, from, to } = opts;
  const onShift = new Set(onShiftDays(platoons, from, to).map((d) => `${d.platoon}:${d.date}`));

  const rows = await prisma.staffingCache.findMany({
    where: {
      platoon: { in: platoons },
      date: { gte: toDbDate(from), lte: toDbDate(to) },
      station: station == null ? { gte: 1, lte: 99 } : station,
    },
    select: { date: true, platoon: true, data: true },
    orderBy: { date: "asc" },
  });

  const people = new Map<string, TruckHistoryPerson & { shiftKeys: Set<string> }>();
  const trucks = new Map<string, { truck: string; category: TruckCategory; count: number }>();

  for (const row of rows) {
    const date = fromDbDate(row.date);
    const shiftKey = `${row.platoon}:${date}`;
    if (!onShift.has(shiftKey)) continue;

    const data = row.data as CachedStation;
    for (const truck of data?.trucks ?? []) {
      const truckName = (truck.truck || "").trim();
      if (!truckName || truckName === "_headcount") continue;
      const category = categoryForType(truck.type || "");

      for (const member of truck.crew ?? []) {
        const name = (member.name || "").trim();
        if (!name || isOffStatus(member.status || "")) continue;

        let p = people.get(name);
        if (!p) {
          p = {
            name, rank: "", platoons: [], shifts: 0, byCategory: {}, byTruck: {},
            firstDate: date, lastDate: date, shiftKeys: new Set(),
          };
          people.set(name, p);
        }
        // Rows are date-ordered, so the last rank seen is the most recent one.
        if (member.rank) p.rank = member.rank;
        if (!p.platoons.includes(row.platoon)) p.platoons.push(row.platoon);
        p.shiftKeys.add(shiftKey);
        p.byCategory[category] = (p.byCategory[category] ?? 0) + 1;
        p.byTruck[truckName] = (p.byTruck[truckName] ?? 0) + 1;
        p.lastDate = date;

        const t = trucks.get(truckName) ?? { truck: truckName, category, count: 0 };
        t.count++;
        trucks.set(truckName, t);
      }
    }
  }

  const list: TruckHistoryPerson[] = [...people.values()].map(({ shiftKeys, ...p }) => ({
    ...p,
    platoons: p.platoons.sort(),
    shifts: shiftKeys.size,
  }));
  list.sort((a, b) => b.shifts - a.shifts || a.name.localeCompare(b.name));

  return {
    people: list,
    trucks: [...trucks.values()].sort((a, b) => b.count - a.count),
  };
}

// ---------------------------------------------------------------------------
// Background scrape job. One at a time per server; state lives on globalThis so
// every route module sees the same job.

interface JobState extends TruckHistoryJobStatus {
  cancelRequested: boolean;
}

const g = globalThis as unknown as { __truckHistoryJob?: JobState };

function emptyJob(): JobState {
  return {
    running: false, total: 0, done: 0, failed: 0, current: null,
    startedAt: null, finishedAt: null, avgMs: null, cancelled: false,
    label: null, cancelRequested: false,
  };
}

export function getJobStatus(): TruckHistoryJobStatus {
  const job = g.__truckHistoryJob ?? emptyJob();
  return {
    running: job.running, total: job.total, done: job.done, failed: job.failed,
    current: job.current, startedAt: job.startedAt, finishedAt: job.finishedAt,
    avgMs: job.avgMs, cancelled: job.cancelled, label: job.label,
  };
}

export function cancelJob(): void {
  if (g.__truckHistoryJob?.running) g.__truckHistoryJob.cancelRequested = true;
}

export function startScrapeJob(
  creds: { username: string; password: string },
  days: { platoon: string; date: string }[],
  label: string
): boolean {
  if (g.__truckHistoryJob?.running) return false;

  const job: JobState = {
    ...emptyJob(),
    running: true,
    total: days.length,
    startedAt: Date.now(),
    label,
  };
  g.__truckHistoryJob = job;

  (async () => {
    const { scrapeAndCacheRoster } = await import("./cron");
    let elapsed = 0;
    for (const day of days) {
      if (job.cancelRequested) {
        job.cancelled = true;
        break;
      }
      job.current = `PLT-${day.platoon} ${day.date}`;
      const t0 = Date.now();
      const ok = await scrapeAndCacheRoster(creds.username, creds.password, day.platoon, day.date);
      elapsed += Date.now() - t0;
      job.done++;
      if (!ok) job.failed++;
      job.avgMs = Math.round(elapsed / job.done);
    }
  })()
    .catch((err) => console.error("[truck-history] Job crashed:", err))
    .finally(() => {
      job.running = false;
      job.current = null;
      job.finishedAt = Date.now();
      console.log(`[truck-history] Job finished: ${job.done}/${job.total} (${job.failed} failed)`);
    });

  return true;
}
