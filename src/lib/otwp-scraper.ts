import { chromium, type Browser, type Page } from "playwright";
import {
  OT_CODES,
  PLATOON_ROSTER_VIEW_IDS,
  TELESTAFF_BASE_URL,
} from "./types";

export { OT_CODES };
export type { OTCode } from "./types";

let browser: Browser | null = null;

async function getBrowser(): Promise<Browser> {
  if (!browser || !browser.isConnected()) {
    browser = await chromium.launch({ headless: true });
  }
  return browser;
}

async function login(page: Page, username: string, password: string): Promise<void> {
  await page.goto(`${TELESTAFF_BASE_URL}/telestaff/login`, {
    waitUntil: "domcontentloaded",
    timeout: 30000,
  });
  await page.fill("#username", username);
  await page.fill("#password", password);
  await page.getByRole("button", { name: "Sign In" }).click();
  await page.waitForFunction(
    () => !window.location.href.includes("/login"),
    { timeout: 30000 }
  );
  console.log("[otwp] Logged in");
}

function formatDateMMDDYYYY(dateStr: string): string {
  // Convert YYYY-MM-DD to MM/DD/YYYY
  const [yyyy, mm, dd] = dateStr.split("-");
  return `${mm}/${dd}/${yyyy}`;
}

function formatDateForUrl(dateStr: string): string {
  return dateStr.replace(/-/g, "");
}

export interface OTCodeCounts {
  total: number;
  byCode: Record<string, number>;
  names: string[];
}

async function scrapeOTWPForPlatoonDate(
  page: Page,
  platoon: string,
  date: string,
  isFirstLoad: boolean
): Promise<OTCodeCounts> {
  const viewId = PLATOON_ROSTER_VIEW_IDS[platoon];
  console.log(`[otwp] Scraping PLT-${platoon} on ${date}...`);

  if (isFirstLoad) {
    // Navigate to roster page first time
    const rosterUrl = `${TELESTAFF_BASE_URL}/telestaff/roster/d%5B${formatDateForUrl(date)}%5D`;
    await page.goto(rosterUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2000);
  } else {
    // Change the date using the date input
    await page.fill("#targetDate", "");
    await page.fill("#targetDate", formatDateMMDDYYYY(date));
    await page.keyboard.press("Enter");
    await page.waitForTimeout(3000);
  }

  // Select platoon from dropdown
  await page.click("#rosterView", { timeout: 10000 });
  await page.waitForTimeout(500);
  await Promise.all([
    page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 }),
    page.click(`a[value="${viewId}"]`),
  ]);
  await page.waitForTimeout(5000);

  // Open People Panel
  try {
    await page.click('span.icon-k-hm-manage-attendance', { timeout: 10000 });
    await page.waitForTimeout(2000);
  } catch {
    console.log("[otwp] People panel button not found, trying parent click");
    await page.click('button:has(span.icon-k-hm-manage-attendance)', { timeout: 5000 });
    await page.waitForTimeout(2000);
  }

  const searchInput = page.locator('input[placeholder="Search"][aria-controls*="locatePerson"]');
  await searchInput.waitFor({ state: "visible", timeout: 10000 });

  // Search each code explicitly rather than a single "OT" query. The People Panel search
  // is a substring match, not a glob — "OT" would also match names containing "ot"
  // (Scott, Elliot, Booth), making the row count meaningless. The roster load above is
  // what costs ~10s; an extra search is ~3s.
  const byCode: Record<string, number> = {};
  const allNames: string[] = [];

  for (const code of OT_CODES) {
    await searchInput.fill("");
    await page.waitForTimeout(500);
    await searchInput.fill(code);
    await page.waitForTimeout(3000);

    const names = (await page.locator("a.nameSingleEditLink").allTextContents()).map((n) =>
      n.trim()
    );
    byCode[code] = names.length;
    allNames.push(...names);
  }

  const total = Object.values(byCode).reduce((s, n) => s + n, 0);
  console.log(
    `[otwp] PLT-${platoon} on ${date}: ${total} call-ins (` +
      OT_CODES.map((c) => `${c}=${byCode[c]}`).join(", ") +
      ")"
  );

  // Clear the search for the next iteration
  await searchInput.fill("");
  await page.waitForTimeout(500);

  return { total, byCode, names: allNames };
}

export interface OTWPResult {
  date: string;
  dayShiftPlatoon: string;
  /** Total call-ins across every OT code — this is the number the UI shows. */
  dayShiftCount: number;
  /** Per-code breakdown, e.g. { OTWP: 9, OTNP: 2 }. */
  dayShiftByCode: Record<string, number>;
  dayShiftNames: string[];
  nightShiftPlatoon: string;
  nightShiftCount: number;
  nightShiftByCode: Record<string, number>;
  nightShiftNames: string[];
}

export async function scrapeOTWPForDates(
  username: string,
  password: string,
  dates: { date: string; dayShiftPlatoon: string; nightShiftPlatoon: string }[]
): Promise<OTWPResult[]> {
  const b = await getBrowser();
  const context = await b.newContext();
  const page = await context.newPage();
  const results: OTWPResult[] = [];

  try {
    await login(page, username, password);

    let isFirst = true;
    for (const entry of dates) {
      const empty = (): OTCodeCounts => ({ total: 0, byCode: {}, names: [] });
      let dayResult: OTCodeCounts = empty();
      let nightResult: OTCodeCounts = empty();

      try {
        dayResult = await scrapeOTWPForPlatoonDate(
          page, entry.dayShiftPlatoon, entry.date, isFirst
        );
        isFirst = false;
      } catch (err) {
        console.error(`[otwp] Failed day shift PLT-${entry.dayShiftPlatoon} on ${entry.date}:`, err);
      }

      try {
        nightResult = await scrapeOTWPForPlatoonDate(
          page, entry.nightShiftPlatoon, entry.date, false
        );
      } catch (err) {
        console.error(`[otwp] Failed night shift PLT-${entry.nightShiftPlatoon} on ${entry.date}:`, err);
      }

      results.push({
        date: entry.date,
        dayShiftPlatoon: entry.dayShiftPlatoon,
        dayShiftCount: dayResult.total,
        dayShiftByCode: dayResult.byCode,
        dayShiftNames: dayResult.names,
        nightShiftPlatoon: entry.nightShiftPlatoon,
        nightShiftCount: nightResult.total,
        nightShiftByCode: nightResult.byCode,
        nightShiftNames: nightResult.names,
      });

      // Update call-in DB with OTWP names
      try {
        const { updateFromOTWP } = await import("./callin-db");
        const { canBeCalledIn } = await import("./rotation");
        // Figure out which platoons were eligible and got called in
        for (const plt of ["1", "2", "3", "4"]) {
          if (!canBeCalledIn(entry.date, plt)) continue;
          // Day shift OTWP — these off-duty people worked on the day shift platoon
          if (dayResult.names.length > 0) {
            await updateFromOTWP(plt, dayResult.names, entry.date, "day").catch(() => {});
          }
          // Night shift OTWP
          if (nightResult.names.length > 0) {
            await updateFromOTWP(plt, nightResult.names, entry.date, "night").catch(() => {});
          }
        }
      } catch (err) {
        console.error(`[otwp] Failed to update call-in DB:`, err);
      }
    }
  } finally {
    await context.close();
  }

  return results;
}

// Cache
const otwpCache = new Map<string, { results: OTWPResult[]; time: number }>();
const OTWP_CACHE_TTL = 30 * 60 * 1000; // 30 minutes

export function getCachedOTWP(key: string): OTWPResult[] | null {
  const entry = otwpCache.get(key);
  if (!entry || Date.now() - entry.time > OTWP_CACHE_TTL) return null;
  return entry.results;
}

export function setCachedOTWP(key: string, results: OTWPResult[]): void {
  otwpCache.set(key, { results, time: Date.now() });
}

process.on("beforeExit", async () => {
  if (browser) {
    await browser.close();
    browser = null;
  }
});
