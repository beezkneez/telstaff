// Historical OT backfill — counts only, one row per (date, platoon, shift, code).
//
// Searches each OT code EXPLICITLY in the People Panel and counts the result rows.
// That means it needs no knowledge of the panel's DOM structure beyond the row
// selector the existing scraper already relies on (a.nameSingleEditLink), because
// "search OTWP, count rows" gives the OTWP count directly.
//
// Runs locally, writes to whatever DATABASE_URL points at. Resumable: anything already
// in the table is skipped, so stopping and restarting costs nothing.
//
// Usage:
//   node --env-file=.env scripts/backfill-ot.mjs --from 2025-01-01 --to 2025-12-31
//   node --env-file=.env scripts/backfill-ot.mjs --from 2026-01-01 --to 2026-08-22
//   node --env-file=.env scripts/backfill-ot.mjs --from 2025-01-01 --to 2025-03-31 --codes OTWP,OTNP
//   node --env-file=.env scripts/backfill-ot.mjs --validate --from 2026-04-01 --to 2026-06-30
//   node --env-file=.env scripts/backfill-ot.mjs --from 2025-01-01 --to 2025-12-31 --limit 3 --dry-run
//
// Flags:
//   --from / --to    date range, inclusive (required)
//   --codes          comma-separated OT codes to search (default: OTWP,OTNP)
//   --limit N        only process the first N dates — use for a quick smoke test
//   --dry-run        scrape but write nothing
//   --validate       re-scrape dates that ALREADY have data and report any mismatch
//                    instead of writing. Cheapest possible check that Telestaff serves
//                    old dates correctly.
//   --min-delay/--max-delay   seconds between roster loads (default 12 / 25)
//
// Requires in env: TELESTAFF_USER, TELESTAFF_PASS, DATABASE_URL

import { chromium } from "playwright";
import pg from "pg";

const BASE_URL = "https://edmontonfirerescue-tsc.prd.mykronos.com";

// Mirrors PLATOON_ROSTER_VIEW_IDS in src/lib/types.ts.
const PLATOON_ROSTER_VIEW_IDS = { 1: "192_1", 2: "193_1", 3: "194_1", 4: "195_1" };

// ---------------------------------------------------------------------------
// Rotation — a faithful port of src/lib/rotation.ts. This script is plain .mjs and
// cannot import the TypeScript source, so the logic is duplicated. IF ROTATION.TS
// EVER CHANGES, CHANGE IT HERE TOO.
// ---------------------------------------------------------------------------
const EPOCH = new Date("2026-03-16T00:00:00");
const PLATOON_OFFSETS = { "3": 0, "1": 4, "2": 8, "4": 12 };

function getCycleDay(dateStr, platoon) {
  const d = new Date(dateStr + "T12:00:00");
  const offset = PLATOON_OFFSETS[platoon] ?? 0;
  const diffDays = Math.floor((d.getTime() - EPOCH.getTime()) / 86400000);
  return (((diffDays - offset) % 16) + 16) % 16;
}

function getShiftType(dateStr, platoon) {
  const c = getCycleDay(dateStr, platoon);
  if (c <= 1) return "day";
  if (c <= 3) return "night";
  if (c <= 5) return "off-short";
  if (c <= 7) return "day";
  if (c <= 9) return "night";
  return "off-long";
}

function getOnShiftPlatoons(dateStr) {
  let dayShift = null;
  let nightShift = null;
  for (const plt of ["1", "2", "3", "4"]) {
    const t = getShiftType(dateStr, plt);
    if (t === "day") dayShift = plt;
    if (t === "night") nightShift = plt;
  }
  return { dayShift, nightShift };
}

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = { codes: ["OTWP", "OTNP"], minDelay: 12, maxDelay: 25 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--from") out.from = argv[++i];
    else if (a === "--to") out.to = argv[++i];
    else if (a === "--codes") out.codes = argv[++i].split(",").map((c) => c.trim()).filter(Boolean);
    else if (a === "--limit") out.limit = parseInt(argv[++i], 10);
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--validate") out.validate = true;
    else if (a === "--min-delay") out.minDelay = parseFloat(argv[++i]);
    else if (a === "--max-delay") out.maxDelay = parseFloat(argv[++i]);
  }
  return out;
}

function eachDate(from, to) {
  const dates = [];
  const d = new Date(from + "T12:00:00");
  const end = new Date(to + "T12:00:00");
  while (d <= end) {
    dates.push(d.toISOString().split("T")[0]);
    d.setDate(d.getDate() + 1);
  }
  return dates;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[backfill ${new Date().toISOString().slice(11, 19)}]`, ...a);

function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h${String(m).padStart(2, "0")}m` : `${m}m${String(s % 60).padStart(2, "0")}s`;
}

// ---------------------------------------------------------------------------
// Telestaff
// ---------------------------------------------------------------------------
async function login(page, username, password) {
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

// A 6-hour run will outlive the Telestaff session. Detect the bounce and re-auth
// rather than dying two thirds of the way through.
async function ensureSession(page, username, password) {
  if (page.url().includes("/login")) {
    log("Session expired — re-authenticating");
    await login(page, username, password);
    return true;
  }
  return false;
}

async function loadRoster(page, dateStr, platoon) {
  const urlDate = dateStr.replace(/-/g, "");
  const viewId = PLATOON_ROSTER_VIEW_IDS[platoon];
  // Date and platoon view in a single navigation — avoids driving the #rosterView
  // dropdown 1,200 times, which is the flakiest part of the existing scraper.
  const url =
    `${BASE_URL}/telestaff/roster/d%5B${urlDate}%5D` +
    `?rosterViewId=${viewId}&dynamicDateOffSet=0&collapsedStateChanges=&refresh=true`;
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(3500);
}

async function openPeoplePanel(page) {
  try {
    await page.click("span.icon-k-hm-manage-attendance", { timeout: 10000 });
  } catch {
    await page.click("button:has(span.icon-k-hm-manage-attendance)", { timeout: 5000 });
  }
  await page.waitForTimeout(2000);
  const searchInput = page.locator('input[placeholder="Search"][aria-controls*="locatePerson"]');
  await searchInput.waitFor({ state: "visible", timeout: 15000 });
  return searchInput;
}

async function countForCode(page, searchInput, code) {
  await searchInput.fill("");
  await page.waitForTimeout(400);
  await searchInput.fill(code);
  await page.waitForTimeout(3000);
  const n = await page.locator("a.nameSingleEditLink").count();
  return n;
}

// ---------------------------------------------------------------------------
// DB
// ---------------------------------------------------------------------------
async function assertSchema(client) {
  const r = await client.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'OTWPCache' AND column_name = 'code'`
  );
  if (r.rowCount === 0) {
    console.error(
      '\nERROR: "OTWPCache" has no "code" column.\n' +
        "Apply the schema change from docs/OT-BACKFILL-HANDOFF.md (step 2) first,\n" +
        "otherwise OTWP and OTNP counts would overwrite each other.\n"
    );
    process.exit(1);
  }
}

async function loadExisting(client, from, to) {
  const r = await client.query(
    `SELECT date, platoon, shift, code, count FROM "OTWPCache" WHERE date >= $1 AND date <= $2`,
    [from, to]
  );
  const m = new Map();
  for (const row of r.rows) {
    const d = row.date instanceof Date ? row.date.toISOString().split("T")[0] : String(row.date);
    m.set(`${d}|${row.platoon}|${row.shift}|${row.code}`, row.count);
  }
  return m;
}

async function upsert(client, dateStr, platoon, shift, code, count) {
  await client.query(
    `INSERT INTO "OTWPCache" (id, date, platoon, shift, code, count, "scrapedAt")
     VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, now())
     ON CONFLICT (date, platoon, shift, code)
     DO UPDATE SET count = EXCLUDED.count, "scrapedAt" = now()`,
    [dateStr, platoon, shift, code, count]
  );
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.from || !args.to) {
    console.error("Missing --from / --to. See the usage block at the top of this file.");
    process.exit(1);
  }

  const username = process.env.TELESTAFF_USER;
  const password = process.env.TELESTAFF_PASS;
  if (!username || !password) {
    console.error("Missing TELESTAFF_USER / TELESTAFF_PASS in env.");
    process.exit(1);
  }
  if (!process.env.DATABASE_URL) {
    console.error("Missing DATABASE_URL in env.");
    process.exit(1);
  }

  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  if (!args.dryRun) await assertSchema(client);

  let dates = eachDate(args.from, args.to);
  if (args.limit) dates = dates.slice(0, args.limit);

  const existing = await loadExisting(client, args.from, args.to);

  // Build the work list: one unit per (date, shift-platoon). Codes are searched within
  // a unit, because the roster page load is what costs ~10s — extra searches are ~3s.
  const units = [];
  for (const d of dates) {
    const { dayShift, nightShift } = getOnShiftPlatoons(d);
    for (const [shift, plt] of [["day", dayShift], ["night", nightShift]]) {
      if (!plt) continue;
      const missing = args.codes.filter((c) => !existing.has(`${d}|${plt}|${shift}|${c}`));
      const present = args.codes.filter((c) => existing.has(`${d}|${plt}|${shift}|${c}`));
      if (args.validate) {
        // Validate mode only cares about units we ALREADY have numbers for.
        if (present.length > 0) units.push({ date: d, platoon: plt, shift, codes: present });
      } else if (missing.length > 0) {
        units.push({ date: d, platoon: plt, shift, codes: missing });
      }
    }
  }

  const skipped = dates.length * 2 - units.length;
  log(`Range ${args.from} → ${args.to} (${dates.length} days)`);
  log(`Codes: ${args.codes.join(", ")}`);
  log(`${units.length} roster loads to do, ${skipped} already done/not applicable`);
  if (args.validate) log("VALIDATE MODE — comparing against stored counts, writing nothing");
  if (args.dryRun) log("DRY RUN — writing nothing");
  if (units.length === 0) {
    log("Nothing to do.");
    await client.end();
    return;
  }
  const avgDelay = (args.minDelay + args.maxDelay) / 2;
  log(`Estimated runtime: ~${fmtDuration(units.length * (14 + avgDelay) * 1000)}`);

  const browser = await chromium.launch({ headless: process.env.HEADLESS !== "false" });
  const context = await browser.newContext();
  const page = await context.newPage();

  const started = Date.now();
  let done = 0;
  let failed = 0;
  const mismatches = [];

  try {
    await login(page, username, password);

    for (const unit of units) {
      const { date: d, platoon, shift, codes } = unit;
      try {
        await loadRoster(page, d, platoon);
        await ensureSession(page, username, password);
        const searchInput = await openPeoplePanel(page);

        for (const code of codes) {
          const count = await countForCode(page, searchInput, code);

          if (args.validate) {
            const prev = existing.get(`${d}|${platoon}|${shift}|${code}`);
            const ok = prev === count;
            if (!ok) mismatches.push({ date: d, platoon, shift, code, stored: prev, rescraped: count });
            log(`${d} ${shift} PLT-${platoon} ${code}: stored=${prev} rescraped=${count} ${ok ? "OK" : "*** MISMATCH ***"}`);
          } else {
            if (!args.dryRun) await upsert(client, d, platoon, shift, code, count);
            log(`${d} ${shift} PLT-${platoon} ${code}: ${count}`);
          }
        }
      } catch (err) {
        failed++;
        console.error(`[backfill] FAILED ${d} ${shift} PLT-${platoon}:`, err.message);
        // Re-establish a clean page rather than compounding a broken state.
        try {
          await ensureSession(page, username, password);
        } catch { /* next iteration will retry the whole unit */ }
      }

      done++;
      if (done % 10 === 0 || done === units.length) {
        const elapsed = Date.now() - started;
        const eta = (elapsed / done) * (units.length - done);
        log(`--- ${done}/${units.length} (${Math.round((done / units.length) * 100)}%), ${failed} failed, elapsed ${fmtDuration(elapsed)}, ETA ${fmtDuration(eta)} ---`);
      }

      if (done < units.length) {
        const delay = args.minDelay + Math.random() * (args.maxDelay - args.minDelay);
        await sleep(delay * 1000);
      }
    }
  } finally {
    await context.close();
    await browser.close();
  }

  log(`Complete. ${done} units, ${failed} failed.`);

  if (args.validate) {
    console.log("\n========== VALIDATION ==========");
    if (mismatches.length === 0) {
      console.log(`All ${done} re-scraped units matched their stored counts.`);
      console.log("Telestaff serves historical dates accurately. Safe to run the full backfill.");
    } else {
      console.log(`${mismatches.length} MISMATCH(ES) — do NOT trust a full historical backfill yet:`);
      for (const m of mismatches) {
        console.log(`  ${m.date} ${m.shift} PLT-${m.platoon} ${m.code}: stored=${m.stored} rescraped=${m.rescraped}`);
      }
    }
    console.log("================================\n");
  }

  if (failed > 0) {
    log(`Re-run the same command to retry the ${failed} failed unit(s) — completed work is skipped.`);
  }

  await client.end();
}

main().catch((err) => {
  console.error("[backfill] FATAL:", err);
  process.exit(1);
});
