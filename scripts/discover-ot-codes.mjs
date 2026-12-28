// Discovery run — answers two questions before we commit to hours of backfill scraping:
//
//   1. Which OT* codes actually exist in the Telestaff People Panel? (Is OTNP real?)
//   2. Does the panel's search match on the CODE only, or on names too?
//
// Question 2 decides the whole backfill strategy. If searching "OT" returns only
// OT-coded rows, one search per platoon-date gets every code at once. If it also
// matches names containing "ot" (Scott, Elliot, Foster...), we have to search each
// code explicitly instead — still fine, just +3s per code per platoon-date.
//
// This does NOT write to any database and scrapes at most a handful of pages.
//
// Usage:
//   node --env-file=.env scripts/discover-ot-codes.mjs
//   node --env-file=.env scripts/discover-ot-codes.mjs 2026-08-18 2
//   HEADLESS=false node --env-file=.env scripts/discover-ot-codes.mjs   # watch it work
//
// Requires in env: TELESTAFF_USER, TELESTAFF_PASS

import { chromium } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const BASE_URL = "https://edmontonfirerescue-tsc.prd.mykronos.com";

// Mirrors PLATOON_ROSTER_VIEW_IDS in src/lib/types.ts. Kept as a literal copy because
// this script is plain .mjs and can't import from the TypeScript source.
const PLATOON_ROSTER_VIEW_IDS = { 1: "192_1", 2: "193_1", 3: "194_1", 4: "195_1" };

const OUT_DIR = path.join(process.cwd(), "scratch", "ot-discovery");

// Search terms to try, in order. "OT" is the one that matters — the rest confirm
// whether each specific code exists and how many rows it returns on its own.
const SEARCH_TERMS = ["OT", "OTWP", "OTNP"];

const date = process.argv[2] || new Date(Date.now() - 2 * 86400000).toISOString().split("T")[0];
const platoon = process.argv[3] || null; // null = whichever platoon the roster opens on

function log(...args) {
  console.log("[discover]", ...args);
}

async function login(page, username, password) {
  log("Logging in...");
  await page.goto(`${BASE_URL}/telestaff/login`, { waitUntil: "domcontentloaded", timeout: 30000 });
  // UKG login redesign (Nov 2026): no stable input ids, button reads "Sign in".
  const user = page.locator('#username, input[name^="ukg-input-id"][type="text"]').first();
  const pass = page.locator('#password, input[name^="ukg-input-id"][type="password"]').first();
  await user.waitFor({ state: "visible", timeout: 30000 });
  await user.fill(username);
  await pass.fill(password);
  const visibleBtn = page.getByRole("button", { name: /sign in/i }).filter({ visible: true });
  if (await visibleBtn.count()) await visibleBtn.first().click({ timeout: 10000 }).catch(() => pass.press("Enter"));
  else await pass.press("Enter");
  await page.waitForFunction(() => !window.location.href.includes("/login"), { timeout: 30000 });
  log("Logged in");
}

async function openRoster(page, date, platoon) {
  const urlDate = date.replace(/-/g, "");
  log(`Loading roster for ${date}...`);
  await page.goto(`${BASE_URL}/telestaff/roster/d%5B${urlDate}%5D`, {
    waitUntil: "domcontentloaded",
    timeout: 30000,
  });
  await page.waitForTimeout(3000);

  if (platoon) {
    const viewId = PLATOON_ROSTER_VIEW_IDS[platoon];
    if (!viewId) throw new Error(`Unknown platoon "${platoon}" — expected 1-4`);
    log(`Selecting PLT-${platoon} (view ${viewId})...`);
    await page.click("#rosterView", { timeout: 10000 });
    await page.waitForTimeout(500);
    await Promise.all([
      page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 }),
      page.click(`a[value="${viewId}"]`),
    ]);
    await page.waitForTimeout(5000);
  }
}

async function openPeoplePanel(page) {
  log("Opening People Panel...");
  try {
    await page.click("span.icon-k-hm-manage-attendance", { timeout: 10000 });
  } catch {
    await page.click("button:has(span.icon-k-hm-manage-attendance)", { timeout: 5000 });
  }
  await page.waitForTimeout(2500);

  const searchInput = page.locator('input[placeholder="Search"][aria-controls*="locatePerson"]');
  await searchInput.waitFor({ state: "visible", timeout: 15000 });
  return searchInput;
}

async function runSearch(page, searchInput, term) {
  await searchInput.fill("");
  await page.waitForTimeout(600);
  await searchInput.fill(term);
  await page.waitForTimeout(3500);

  const names = (await page.locator("a.nameSingleEditLink").allTextContents()).map((n) => n.trim());

  // The search box's aria-controls points at the results container, so we can grab the
  // real DOM without guessing a selector. That HTML is what tells us where the code lives
  // relative to the name — which is exactly what the backfill parser will need.
  let containerHtml = null;
  let containerText = null;
  const controlsId = await searchInput.getAttribute("aria-controls");
  if (controlsId) {
    // Attribute selector rather than `#id` — the id may contain characters that need CSS
    // escaping, and CSS.escape() is a browser API that doesn't exist here in Node.
    const container = page.locator(`[id="${controlsId.replace(/"/g, '\\"')}"]`);
    if (await container.count()) {
      containerHtml = await container.first().evaluate((el) => el.outerHTML);
      containerText = await container.first().innerText();
    }
  }

  // Any token that looks like an OT code, pulled from the visible text of the results.
  const codes = [...new Set((containerText || "").match(/\bOT[A-Z0-9]{1,4}\b/g) || [])].sort();

  return { term, count: names.length, names, codes, containerHtml, containerText, controlsId };
}

async function main() {
  const username = process.env.TELESTAFF_USER;
  const password = process.env.TELESTAFF_PASS;
  if (!username || !password) {
    console.error("Missing TELESTAFF_USER / TELESTAFF_PASS in env.");
    console.error("Add them to .env, or run with:");
    console.error('  TELESTAFF_USER=you TELESTAFF_PASS=secret node --env-file=.env scripts/discover-ot-codes.mjs');
    process.exit(1);
  }

  await mkdir(OUT_DIR, { recursive: true });

  const browser = await chromium.launch({ headless: process.env.HEADLESS !== "false" });
  const context = await browser.newContext();
  const page = await context.newPage();
  const results = [];

  try {
    await login(page, username, password);
    await openRoster(page, date, platoon);
    const searchInput = await openPeoplePanel(page);

    for (const term of SEARCH_TERMS) {
      log(`Searching "${term}"...`);
      const r = await runSearch(page, searchInput, term);
      log(`  "${term}" -> ${r.count} rows, codes seen: ${r.codes.join(", ") || "(none)"}`);
      results.push(r);

      if (r.containerHtml) {
        await writeFile(path.join(OUT_DIR, `results-${term}.html`), r.containerHtml, "utf8");
      }
      if (r.containerText) {
        await writeFile(path.join(OUT_DIR, `results-${term}.txt`), r.containerText, "utf8");
      }
    }

    await page.screenshot({ path: path.join(OUT_DIR, "people-panel.png"), fullPage: false });

    const summary = {
      date,
      platoon,
      scrapedAt: new Date().toISOString(),
      terms: results.map(({ term, count, codes, names, controlsId }) => ({
        term,
        count,
        codes,
        controlsId,
        sampleNames: names.slice(0, 10),
      })),
    };
    await writeFile(path.join(OUT_DIR, "summary.json"), JSON.stringify(summary, null, 2), "utf8");

    // ---- The verdict ----
    const otSearch = results.find((r) => r.term === "OT");
    const otwp = results.find((r) => r.term === "OTWP");
    const otnp = results.find((r) => r.term === "OTNP");

    console.log("\n========== VERDICT ==========");
    console.log(`Date scraped: ${date}${platoon ? ` (PLT-${platoon})` : " (default roster view)"}`);
    console.log(`\nOT codes found in results text: ${otSearch?.codes.join(", ") || "(none detected)"}`);
    console.log(`\n  "OT"   -> ${otSearch?.count ?? "?"} rows`);
    console.log(`  "OTWP" -> ${otwp?.count ?? "?"} rows`);
    console.log(`  "OTNP" -> ${otnp?.count ?? "?"} rows   <-- is OTNP real?`);

    if (otnp && otnp.count === 0) {
      console.log("\n  => OTNP returned nothing on this date. Either it is not a real code,");
      console.log("     or nobody was on it this particular day. Re-run on 2-3 other dates");
      console.log("     before concluding it does not exist.");
    } else if (otnp && otnp.count > 0) {
      console.log("\n  => OTNP IS REAL. It needs to be in the backfill.");
    }

    if (otSearch && otwp) {
      const sumOfParts = (otwp.count || 0) + (otnp?.count || 0);
      if (otSearch.count > sumOfParts) {
        console.log(`\n  => WARNING: "OT" returned ${otSearch.count} rows but the specific codes`);
        console.log(`     only account for ${sumOfParts}. The search is almost certainly matching`);
        console.log(`     NAMES too (Scott, Elliot, Foster...). One-search-gets-all will NOT work —`);
        console.log(`     the backfill must search each code explicitly.`);
      } else {
        console.log(`\n  => "OT" (${otSearch.count}) is consistent with the sum of specific codes`);
        console.log(`     (${sumOfParts}). One search per platoon-date can likely capture every code.`);
      }
    }

    console.log(`\nArtifacts written to: ${OUT_DIR}`);
    console.log("  results-OT.html   <- inspect this to find where the CODE sits vs the name");
    console.log("  summary.json");
    console.log("=============================\n");
  } finally {
    await context.close();
    await browser.close();
  }
}

main().catch((err) => {
  console.error("[discover] FAILED:", err);
  process.exit(1);
});
