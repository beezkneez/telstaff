import cron from "node-cron";
import { prisma } from "./prisma";
import { decrypt } from "./encryption";
import { getOnShiftPlatoons, getLast6Off, getRecentCompletedShifts } from "./rotation";
import { OT_CODES } from "./types";
import type { StationStaffing } from "./types";

let initialized = false;

async function getSystemCredentials(): Promise<{
  username: string;
  password: string;
} | null> {
  // Use the first user with Telestaff credentials
  const user = await prisma.user.findFirst({
    where: {
      telestaff_username: { not: null },
      telestaff_password: { not: null },
    },
    select: { telestaff_username: true, telestaff_password: true },
  });

  if (!user?.telestaff_username || !user?.telestaff_password) return null;

  return {
    username: decrypt(user.telestaff_username),
    password: decrypt(user.telestaff_password),
  };
}

// Returns true when the scrape produced stations and they were saved.
export async function scrapeAndCacheRoster(
  username: string,
  password: string,
  platoon: string,
  date: string
): Promise<boolean> {
  try {
    const { scrapeRoster } = await import("./scraper");
    const stations = await scrapeRoster(username, password, platoon, date);

    // Store each station in the DB
    const dateObj = new Date(date + "T00:00:00Z");
    for (const station of stations) {
      await prisma.staffingCache.upsert({
        where: {
          date_platoon_station: {
            date: dateObj,
            platoon,
            station: station.station,
          },
        },
        update: {
          data: JSON.parse(JSON.stringify(station)),
          scrapedAt: new Date(),
        },
        create: {
          date: dateObj,
          platoon,
          station: station.station,
          data: JSON.parse(JSON.stringify(station)),
          scrapedAt: new Date(),
        },
      });
    }

    console.log(
      `[cron] Cached ${stations.length} stations for PLT-${platoon} on ${date}`
    );
    return stations.length > 0;
  } catch (err) {
    console.error(`[cron] Failed roster scrape PLT-${platoon} ${date}:`, err);
    return false;
  }
}

async function scrapeAndCacheOTWP(
  username: string,
  password: string,
  date: string,
  platoon: string,
  shift: string
): Promise<void> {
  try {
    const { scrapeOTWPForDates } = await import("./otwp-scraper");
    const shifts = getOnShiftPlatoons(date);
    const targetPlatoon =
      shift === "day" ? shifts.dayShift : shifts.nightShift;
    if (!targetPlatoon) return;

    const results = await scrapeOTWPForDates(username, password, [
      {
        date,
        dayShiftPlatoon: shifts.dayShift || "",
        nightShiftPlatoon: shifts.nightShift || "",
      },
    ]);

    if (results.length > 0) {
      const r = results[0];
      const dateObj = new Date(date + "T00:00:00Z");

      // One row per OT code. Every code must be written on every scrape, including
      // zero counts — a missing row is indistinguishable from "not scraped yet" to the
      // cache-hit check in /api/overtime/otwp, which would re-scrape forever.
      const writeCodes = async (
        platoon: string,
        shift: "day" | "night",
        byCode: Record<string, number>
      ) => {
        for (const code of OT_CODES) {
          const count = byCode[code] ?? 0;
          await prisma.oTWPCache.upsert({
            where: {
              date_platoon_shift_code: { date: dateObj, platoon, shift, code },
            },
            update: { count, scrapedAt: new Date() },
            create: { date: dateObj, platoon, shift, code, count },
          });
        }
      };

      if (shifts.dayShift) {
        await writeCodes(shifts.dayShift, "day", r.dayShiftByCode);
      }
      if (shifts.nightShift) {
        await writeCodes(shifts.nightShift, "night", r.nightShiftByCode);
      }

      console.log(
        `[cron] Cached OT call-ins for ${date}: day=${r.dayShiftCount} night=${r.nightShiftCount}`
      );
    }
  } catch (err) {
    console.error(`[cron] Failed OTWP scrape ${date}:`, err);
  }
}

export async function runNightlyScrape(): Promise<void> {
  console.log("[cron] Starting nightly scrape...");

  const creds = await getSystemCredentials();
  if (!creds) {
    console.log("[cron] No system credentials available, skipping");
    return;
  }

  const now = new Date();

  // Build list of dates: 10 days back through 16 days ahead (full rotation cycle)
  const dates: string[] = [];
  for (let i = -10; i <= 16; i++) {
    const d = new Date(now);
    d.setDate(d.getDate() + i);
    dates.push(d.toISOString().split("T")[0]);
  }

  console.log(`[cron] Scraping ${dates.length} dates × 4 platoons...`);

  // Scrape all 4 platoons for each date. If the first 4 roster scrapes in a row all fail the
  // login is almost certainly broken (stale password or Telestaff changed its login page),
  // so stop instead of burning ~30s per remaining date/platoon on timeouts.
  let consecutiveFailures = 0;
  let aborted = false;
  outer: for (const date of dates) {
    for (const platoon of ["1", "2", "3", "4"]) {
      const ok = await scrapeAndCacheRoster(creds.username, creds.password, platoon, date);
      consecutiveFailures = ok ? 0 : consecutiveFailures + 1;
      if (consecutiveFailures >= 4) {
        console.error("[cron] 4 roster scrapes in a row failed - login likely broken (stale Telestaff password or changed login page). Aborting nightly scrape.");
        aborted = true;
        break outer;
      }
    }
  }
  if (aborted) return;

  // Scrape OTWP for today + yesterday + each platoon's last 6-off eligible days
  const otwpDatesScraped = new Set<string>();
  const today = now.toISOString().split("T")[0];
  const yesterday = new Date(Date.now() - 86400000).toISOString().split("T")[0];

  // Always scrape today and yesterday
  for (const d of [today, yesterday]) {
    if (!otwpDatesScraped.has(d)) {
      otwpDatesScraped.add(d);
      await scrapeAndCacheOTWP(creds.username, creds.password, d, "", "both");
    }
  }

  // Scrape each platoon's last 6-off eligible days
  for (const platoon of ["1", "2", "3", "4"]) {
    const last6Off = getLast6Off(today, platoon);
    const eligibleDates = last6Off.dates.filter((_, i) => last6Off.eligible[i]);

    for (const d of eligibleDates) {
      if (otwpDatesScraped.has(d)) continue;
      otwpDatesScraped.add(d);
      await scrapeAndCacheOTWP(creds.username, creds.password, d, "", "both");
    }
  }

  // Scrape each platoon's last 2 completed shifts so the recent-call-ins panel always has data,
  // even for dates outside any user's 6-off window.
  for (const platoon of ["1", "2", "3", "4"]) {
    const recent = getRecentCompletedShifts(today, platoon, 2);
    for (const r of recent) {
      if (otwpDatesScraped.has(r.date)) continue;
      otwpDatesScraped.add(r.date);
      await scrapeAndCacheOTWP(creds.username, creds.password, r.date, "", "both");
    }
  }

  // Auto-fill any missing first names on CallInMembers from the fresh rosters we just
  // scraped. Matches by (platoon, lastName) so two firefighters with the same surname
  // on different platoons don't collide.
  try {
    const { enrichFromRoster } = await import("./callin-enrich");
    const res = await enrichFromRoster();
    console.log(`[cron] Enriched ${res.updated} call-in members, ${res.notFound.length} not found`);
  } catch (err) {
    console.error("[cron] Enrich failed:", err);
  }

  console.log("[cron] Nightly scrape complete");
}

// Targeted scrape of today's on-shift platoon for a single shift. Runs cheap — roster + OTWP
// for just (today, shift-platoon) — so we can fire it at 8 AM and 6 PM to catch book-offs
// entered after people arrive without doing the full 27-day bath.
export async function runTodayShiftScrape(shift: "day" | "night"): Promise<void> {
  const creds = await getSystemCredentials();
  if (!creds) {
    console.log("[cron] No system credentials available, skipping");
    return;
  }

  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Edmonton" });
  const onShift = getOnShiftPlatoons(today);
  const platoon = shift === "day" ? onShift.dayShift : onShift.nightShift;
  if (!platoon) {
    console.log(`[cron] No ${shift} shift platoon for ${today}`);
    return;
  }

  console.log(`[cron] Targeted ${shift}-shift scrape — PLT-${platoon} on ${today}`);
  await scrapeAndCacheRoster(creds.username, creds.password, platoon, today);
  await scrapeAndCacheOTWP(creds.username, creds.password, today, "", shift);
}

export function initCron(): void {
  if (initialized) return;
  initialized = true;

  // Use America/Edmonton timezone so DST is handled automatically
  const tz = "America/Edmonton";

  // 3:00 AM MT (full overnight scrape — 27 days × 4 platoons, OTWP history, enrichment)
  cron.schedule("0 3 * * *", () => {
    console.log("[cron] Running 3 AM full scrape...");
    runNightlyScrape().catch((err) => console.error("[cron] 3 AM error:", err));
  }, { timezone: tz });

  // 6:30 AM MT (targeted — today's day shift, pre-shift)
  cron.schedule("30 6 * * *", () => {
    console.log("[cron] Running 6:30 AM day-shift scrape...");
    runTodayShiftScrape("day").catch((err) => console.error("[cron] 6:30 AM error:", err));
  }, { timezone: tz });

  // 7:00 AM MT (targeted — today's day shift, shift start)
  cron.schedule("0 7 * * *", () => {
    console.log("[cron] Running 7 AM day-shift scrape...");
    runTodayShiftScrape("day").catch((err) => console.error("[cron] 7 AM error:", err));
  }, { timezone: tz });

  // 8:00 AM MT (targeted — today's day shift, post-arrival book-offs)
  cron.schedule("0 8 * * *", () => {
    console.log("[cron] Running 8 AM day-shift scrape...");
    runTodayShiftScrape("day").catch((err) => console.error("[cron] 8 AM error:", err));
  }, { timezone: tz });

  // 4:30 PM MT (targeted — tonight's night shift, pre-shift)
  cron.schedule("30 16 * * *", () => {
    console.log("[cron] Running 4:30 PM night-shift scrape...");
    runTodayShiftScrape("night").catch((err) => console.error("[cron] 4:30 PM error:", err));
  }, { timezone: tz });

  // 5:00 PM MT (targeted — tonight's night shift, shift start)
  cron.schedule("0 17 * * *", () => {
    console.log("[cron] Running 5 PM night-shift scrape...");
    runTodayShiftScrape("night").catch((err) => console.error("[cron] 5 PM error:", err));
  }, { timezone: tz });

  // 6:00 PM MT (targeted — tonight's night shift, post-arrival book-offs)
  cron.schedule("0 18 * * *", () => {
    console.log("[cron] Running 6 PM night-shift scrape...");
    runTodayShiftScrape("night").catch((err) => console.error("[cron] 6 PM error:", err));
  }, { timezone: tz });

  console.log("[cron] Scheduled: 3 AM (full), 6:30/7/8 AM (day), 4:30/5/6 PM (night) (America/Edmonton)");

  // Run immediately on startup if no recent data
  setTimeout(() => {
    prisma.staffingCache
      .findFirst({
        where: {
          scrapedAt: { gte: new Date(Date.now() - 12 * 60 * 60 * 1000) },
        },
      })
      .then((recent) => {
        if (!recent) {
          console.log("[cron] No recent data, running initial scrape...");
          runNightlyScrape().catch(console.error);
        } else {
          console.log("[cron] Recent data exists, skipping initial scrape");
        }
      })
      .catch(console.error);
  }, 10000); // Wait 10s for app to settle
}
