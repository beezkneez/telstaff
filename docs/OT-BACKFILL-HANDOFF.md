# OT Backfill — Handoff Brief

**Written:** 2026-08-22
**Goal:** Backfill historical overtime **counts** (OTWP + OTNP + any other OT code) for
**2025-01-01 → 2025-12-31** and **2026-01-01 → today**, then surface a YTD-vs-YTD
comparison on the existing analytics tab.

**Counts only — names are explicitly out of scope** (user decision). This simplifies the
scraper substantially; see step 3.

**Status (updated 2026-08-23):** environment set up, schema migration applied to Railway,
**all three risk gates cleared** — historical reach, OTNP validity, and the 2025 rotation epoch.
**No backfill has been run yet**; the two long jobs are the only remaining work and are
cleared to start.

- `scripts/apply-migration.mjs` — runs a .sql file via the `pg` driver, so no psql needed.
- `scripts/backfill-ot.mjs` — the actual backfill. Resumable, chunkable, dry-runnable.
- `scripts/discover-ot-codes.mjs` — code inventory. Already served its purpose; keep for
  the future.

**Where to run what.** Claude Code's Bash tool caps a foreground command at 10 minutes, so
the multi-hour backfills belong in a plain terminal, not inside a Claude session. Use Claude
for setup, the `--validate` run, and troubleshooting; run the two long backfills yourself.

---

## Why this is needed (the data gap)

⚠️ **This section's original gap table was wrong and has been replaced with measured data
(2026-08-23).** It assumed 2026 was empty before the app's first commit on 2026-03-30. It
isn't — 2026 is populated back to Jan 1. Do not re-derive coverage from commit dates; query it.

Measured against Railway, 2026-08-23:

| Range | Days | What's actually in `OTWPCache` |
|---|---|---|
| 2025-01-01 → 2025-12-31 | 365 | **Nothing.** 0 rows. Confirmed. |
| 2026-01-01 → 2026-08-23 | 234 | **Essentially complete** — 466 rows, 233 day + 233 night, only 2026-07-21 → 07-24 missing |
| OTNP (any date) | — | **Nothing, ever.** Still true. |

218 of those 466 rows are zero-count, which is normal — plenty of shifts needed nobody.

Re-check coverage before trusting any of the above; gaps from Railway downtime or expired
creds are invisible otherwise:

```sql
SELECT date_trunc('month', date) AS mo, count(*) AS rows, sum(count) AS otwp
FROM "OTWPCache" GROUP BY 1 ORDER BY 1;
```

**Both years still need a full pass, but for different reasons.** 2025 has nothing at all.
2026 has complete OTWP but **zero OTNP**, and `backfill-ot.mjs` skips per
`(date, platoon, shift, code)` — not per date — so every 2026 date still needs its roster
loaded to collect OTNP. The 2026 run is *not* cheap just because OTWP is already there; it
only gets faster per-load, searching one code instead of two.

Work list: **~1,198 roster loads** (365 × 2 for 2025, 234 × 2 for 2026).

---

## Step 0 — Which codes exist? ✅ RESOLVED (2026-08-22)

**The overtime codes are `OTWP` and `OTNP`. Those two only.** Confirmed by the user
directly in Telestaff — OTNP is real, and there is no third OT code to chase.

This is already the default in `scripts/backfill-ot.mjs` (`codes: ["OTWP", "OTNP"]`), so
the backfill needs no `--codes` flag.

`scripts/discover-ot-codes.mjs` is retained but **no longer needs to be run**. Keep it for
the future: if a new OT code is ever introduced, it's the tool that finds it.

⚠️ The code list is locked *before* the big run deliberately. Resumability is keyed on
`(date, platoon, shift, code)` — adding a third code afterwards would mean re-loading all
1,198 rosters for a second ~10-hour pass.

---

## Step 1 — Verify the 2025 rotation math ✅ RESOLVED (2026-08-23)

**Was the sharpest risk in this project** — it could silently invalidate all 730 of the 2025
scrapes with no downstream symptom. **Confirmed correct by the user on 2026-08-23** against
five 2025 holiday dates (below). The epoch extrapolates backwards accurately; 2025 platoon
attribution can be trusted.

`src/lib/rotation.ts` derives the on-shift platoon from a 16-day modulo off a hardcoded
epoch:

```js
const EPOCH = new Date("2026-03-16T00:00:00");   // Platoon 3, Block 1 Day 1
const PLATOON_OFFSETS = { "3": 0, "1": 4, "2": 8, "4": 12 };
```

For 2025 dates that's a **~15-month backward extrapolation**. Verified 2026-08-22: the
math is internally consistent — epoch anchors correctly, every date across 2025–2026
resolves to both a day and a night platoon, and the four platoons split evenly (~150 day
shifts each). **That proves the arithmetic, not the epoch.** If the real rotation was ever
adjusted between 2025 and the epoch, every 2025 date resolves to the wrong platoon's
roster and the whole year is quietly garbage.

Checked against reality — the user confirmed all five of these resolve to the right platoons:

| 2025 date | | Day | Night |
|---|---|---|---|
| Jan 1 | New Year's Day | PLT-2 | PLT-3 |
| Jul 1 | Canada Day | PLT-2 | PLT-4 |
| Sep 1 | Labour Day | PLT-4 | PLT-1 |
| Oct 31 | Halloween | PLT-2 | PLT-3 |
| Dec 25 | Christmas Day | PLT-2 | PLT-4 |

Five spread across the year is more than sufficient: a wrong epoch shifts the *entire*
rotation, so it would have failed on the first date, not just some of them. (Jan 1 also
matches the worked example in step 4 — day PLT-2, night PLT-3, called-in PLT-4.)

To re-check in future, cross-reference the platoon colours on
edmontonfirefighters.com/Calendar (yellow=1, red=2, blue=3, green=4).

---

## Step 2 — Schema ✅ DONE (2026-08-22, `npm run build` passes)

`OTWPCache` gained a `code` column, and the unique key moved from
`(date, platoon, shift)` to `(date, platoon, shift, code)`:

```prisma
code String @default("OTWP")   // "OTWP" or "OTNP"
@@unique([date, platoon, shift, code])
@@index([code, date])
```

✅ **Applied to Railway 2026-08-23.** Verified present: the `code` column, the
`OTWPCache_date_platoon_shift_code_key` unique index, and `OTWPCache_code_date_idx`.
All 466 pre-existing rows survived and read as `OTWP`.

```bash
node --env-file=.env scripts/apply-migration.mjs prisma/manual-migrations/001_add_ot_code.sql
```

Idempotent, transactional, no data loss — safe to re-run if you ever need to confirm state.

*Why manual:* `package.json` deploys with `prisma db push --accept-data-loss`, which
reshapes constraints on every Railway boot. Doing it explicitly first means `db push`
finds the schema already correct and becomes a no-op, rather than trusting an
`--accept-data-loss` run to rewrite a unique index over months of scraped history.
Introducing real Prisma migrations would mean baselining an existing production DB and
rewriting the deploy script — a bigger change than this task warrants.

`scripts/backfill-ot.mjs` checks `information_schema` on startup and refuses to run until
the column exists, so OTWP and OTNP can't silently overwrite each other.

### Both codes count as call-ins, everywhere

**User decision, 2026-08-22:** OTNP is counted alongside OTWP throughout. Both mean the
shift was short and somebody was called in off their days off, so there is no reason to
treat them differently — including in the prediction model.

*(An earlier revision pinned everything to OTWP to preserve prior behaviour. That was
reversed — it split a single real-world concept across two numbers.)*

Consequences, all implemented:

- **The nightly cron now scrapes both codes.** Non-negotiable once history includes OTNP:
  the backfill fills OTNP for 2025–2026, but if the cron kept scraping OTWP only, every new
  date would carry one code while historical dates carried two. The trend calculation
  compares recent vs prior weeks and would read that gap as a **real decline in overtime**.
- **Averages are per distinct SHIFT, not per row.** There is now one row per
  `(date, platoon, shift, code)`, so dividing a sum by row count divides by the number of
  codes and halves the average. `historicalAvgPerShift` and the recent-vs-prior trend both
  group back down to distinct shifts first. This matters most across the rollout boundary,
  where older rows have one row per shift and newer rows have two.
- **Every code is written on every scrape, including zero counts.** A missing row is
  indistinguishable from "not scraped yet" to the cache-hit check in
  `/api/overtime/otwp`, which would otherwise re-scrape that date forever.
- **A cache hit requires every code present**, not just one — otherwise a date scraped
  before OTNP existed reads as cached and reports a total that silently omits it.
- `OTWPResult.dayShiftCount` / `nightShiftCount` are now **totals across all codes** (what
  the UI shows), with `dayShiftByCode` / `nightShiftByCode` carrying the split.
- OTNP names flow into the call-in list position tracking (`updateFromOTWP`) the same as
  OTWP names, which follows from OTNP being a call-in.

`OT_CODES` lives in `src/lib/types.ts`, not `otwp-scraper.ts`, so API routes can import it
without pulling Playwright into the server bundle.

Touched: `src/lib/otwp-scraper.ts`, `src/lib/cron.ts`, `src/lib/types.ts`,
`src/app/api/overtime/route.ts`, `src/app/api/overtime/otwp/route.ts`,
`src/app/api/admin/backfill/route.ts`.

Untouched on purpose: `ShiftNote` and `CallInHistory` also have a `date_platoon_shift` key.
Different models — leave them alone.

---

## Step 3 — Backfill script

`scripts/backfill-ot.mjs` — written and lint-clean.

**Because only counts are needed, it searches each code explicitly and counts the result
rows.** "Search `OTWP`, count rows" *is* the OTWP count. That means the script needs no
knowledge of the People Panel's DOM beyond the row selector the existing scraper already
uses (`a.nameSingleEditLink`), and it works whether or not the panel's search also matches
names. Cost is ~3s per extra code against a ~10s roster load — a ~26% overhead that buys
away the entire DOM-structure dependency.

```bash
# 2025
node --env-file=.env scripts/backfill-ot.mjs --from 2025-01-01 --to 2025-12-31
# 2026 YTD
node --env-file=.env scripts/backfill-ot.mjs --from 2026-01-01 --to 2026-08-22
# smoke test — 3 days, no writes
node --env-file=.env scripts/backfill-ot.mjs --from 2025-06-01 --to 2025-06-30 --limit 3 --dry-run
```

Properties:

- **Resumable** — skips anything already in the table. Stopping or crashing costs nothing;
  just re-run the same command.
- **Chunkable** via `--from`/`--to`, so the year can be split across several nights.
- **One navigation per roster** using `?rosterViewId=`, avoiding the `#rosterView` dropdown
  (the flakiest part of the existing scraper) 1,198 times.
- **Re-authenticates mid-run** — a 6-hour job will outlive the Telestaff session.
- **Randomised 12–25s delay** between loads (see Risks).
- **Progress + ETA** every 10 units, since this runs for hours unattended.
- Failures are counted, not fatal; re-running retries only what failed.

⚠️ The script **duplicates the rotation logic** from `src/lib/rotation.ts` because it's
plain `.mjs` and can't import TypeScript. If `rotation.ts` changes, change it here too.

Runtime: ~1,198 loads × (~14s + ~18s delay) ≈ **10–11 hours**, or ~6h at `--min-delay 3
--max-delay 6` if you'd rather go faster and accept a more machine-like pattern.

---

## Step 4 — API + UI

### Both sides of the call-in: NEEDED vs GOT CALLED IN

The user wants both, per the existing `ytdNeeded` / `ytdWorked` split:

| Side | Meaning | Where it comes from |
|---|---|---|
| **NEEDED** | The on-shift platoon that had holes to fill | **Scraped directly.** It *is* `OTWPCache.platoon` — the day/night platoon whose roster was searched. |
| **GOT CALLED IN** | The off-duty platoon whose members took the OT | **Derived from rotation**, no scraping. The platoon in the middle 4 days of its 6-off. |

**No scraper change is needed for this.** The backfill already stores the on-shift platoon
(the NEEDED side), and the CALLED-IN side is pure rotation math over that same row.

**Verified 2026-08-22: exactly ONE platoon is call-in eligible on any given date** — 400/400
dates sampled. It's structural: 4 platoons × 4 eligible days ÷ 16-day cycle = 1.

Consequence for `src/app/api/overtime/route.ts`:

```js
const perPlatoon = entry.count / eligiblePlatoons.length;   // divisor is ALWAYS 1
ytdWorked = ... Math.round(workedMap[p] || 0)               // rounding is a no-op
```

The "split evenly among eligible platoons" hedge is dead code for a case that cannot occur.
**The attribution is exact, not an estimate** — every shift's call-ins belong wholly to one
off-duty platoon. Worth stating plainly in the UI rather than hedging the number.

Eligibility is `cycleDay >= 11 && cycleDay <= 14` (`canBeCalledIn` in `src/lib/rotation.ts`)
— the middle 4 of the 6-day long off; first and last day off are not callable.

Note the three platoons on a date are typically all different, e.g. 2025-01-01:
day = PLT-2, night = PLT-3, called-in = PLT-4.

⚠️ Attribution is keyed on the **entry's date**, so a night shift crossing midnight counts
on the date it started. Existing code already does this; stay consistent or the two years
won't be comparable.

### The comparison ✅ BUILT (2026-08-22)

`GET /api/overtime/analytics` → `src/app/api/overtime/analytics/route.ts`.
Rendered by `src/components/charts/YtdComparison.tsx`, mounted at the top of the existing
analytics tab. **Compares equivalent windows** — Jan 1 → today's month/day in *both* years.
Comparing a full prior year against a partial current year would manufacture a large fake
decline.

Ships: headline totals + delta %, monthly trend line, needed-by-platoon bars,
received-by-platoon bars, stacked OTWP/OTNP by month, day-vs-night tiles.

**Coverage guard.** The response carries `coverage.{current,prior}.{daysWithData,daysInWindow}`
and the UI shows an amber INCOMPLETE DATA banner below 90%. Without it, a gap in the
backfill reads as a real drop in overtime — which is exactly what the page would have shown
before the backfill runs (2025 = 0 → "−100%").

### Charts

Hand-rolled SVG in `src/components/charts/` — no charting dependency:

- `TrendLineChart.tsx` — multi-series line, crosshair + tooltip, breaks the path at nulls
  so a missing month is a hole rather than an interpolated line inventing a trend.
- `GroupedBarChart.tsx` — grouped or stacked, per-mark hover, non-hovered marks dim.
- `scale.ts` — **shared** y-axis ticks. Both charts had the same bug when this was
  duplicated: the tick loop stopped one step below the data max (max 261, step 100 →
  ceiling 200), so anything above the ceiling got a negative y and was clipped off the top
  of the viewBox. It read as a mysterious gap in the line, not as an error. Shared so it
  can only ever be wrong in one place.

Colours validated with the dataviz palette checker against the dark surface (#0c1015):

- **Platoon colours are unchanged and must stay unchanged** — they're the department's real
  colours (yellow/red/blue/green). They pass CVD separation at ΔE 16.3 (deutan). Darkening
  yellow to fix a cosmetic lightness-band warning *collapses* deutan separation to 5.2,
  because darker yellow moves toward red for deuteranopes. Don't "fix" them.
- Current vs prior year: ember + gray, prior dashed. Gray is deliberately low-chroma — it's
  a recessive baseline, not a peer series.
- OTWP vs OTNP: ember + blue, passes every check (ΔE 30.1).

Charts carry `min-w-[560px]` inside `overflow-x-auto`, so on a phone they scroll rather
than shrinking twelve month labels into a smear.

Match existing conventions — `font-display` headings, `font-mono` figures, ember accent for
totals, `var(--platoon-N)` for platoon colours, bordered cards on `bg-surface`.

---

## Risks

**Historical roster accuracy — ✅ RESOLVED 2026-08-23.** The concern was real: the cron only
ever loads dates in a **−10 to +16 day window** (`src/lib/cron.ts`, `for (let i = -10; i <= 16; i++)`),
so before this test the app had never once loaded a date more than ~16 days old. Kronos
systems commonly archive closed pay periods or degrade historical views.

Two tests, both clean:

```bash
# 5 months back — re-scrape dates that already have counts and diff. 10/10 matched, 0 failed.
node --env-file=.env scripts/backfill-ot.mjs --validate --from 2026-04-01 --to 2026-04-30 --limit 5

# 14 months back — nothing stored to diff against, so dry-run and check it returns real data.
node --env-file=.env scripts/backfill-ot.mjs --from 2025-06-01 --to 2025-06-30 --limit 3 --dry-run
```

The `--validate` run matched all ten units, but note **only two of those ten were non-zero** —
a `0 → 0` match is weak evidence, since an empty People Panel looks identical to a quiet shift.
The 2025 dry-run is the stronger result: 6/6 units returned data, OTWP counts of 7 / 11 / 15 / 7 /
0 / 1 and OTNP hits on three of six. **Telestaff serves 14-month-old rosters intact, and OTNP is a
real code returning real counts.** Had the backfill run OTWP-only, those OTNP rows would have been
silently lost.

**Telestaff detection.** ~1,200 loads over several hours is ~3–4 req/min — no server-load
concern for a system serving a whole department. The risk is *pattern*: one account pulling
1,200 sequential roster dates at machine cadence is the shape an audit rule looks for.
Kronos logs access; whether EFR watches those logs is unknown. Mitigating context: this
account already runs a nightly 27-day × 4-platoon scrape (~108 loads) and has since March
without issue. Mitigations already built in: randomised delay; `--from`/`--to` chunking to
split across 3–4 nights.

**Session timeout.** Handled — `ensureSession()` detects a bounce to `/login` and re-auths.

---

## Open questions for the user

1. ~~Which OT codes, and was OTNP real?~~ **Resolved: OTWP + OTNP, confirmed 2026-08-22.**
2. ~~Railway public `DATABASE_URL` for the new machine.~~ **Resolved 2026-08-23** — pulled
   from Railway project "better staff" (`DATABASE_PUBLIC_URL`, `hopper.proxy.rlwy.net:12433`)
   into `.env`. Telestaff credentials are *not* in Railway — the app keeps them AES-encrypted
   in the `User` table — so `TELESTAFF_USER`/`TELESTAFF_PASS` must be entered by hand.
   ⚠️ If the password contains `#`, quote it: `TELESTAFF_PASS="pa#ss"`. Unquoted,
   `node --env-file` treats `#` as a comment and silently truncates the value — the login
   then fails for a reason nothing in the output explains.
3. ~~Has the 2025 rotation been checked against 3 remembered dates?~~ **Resolved 2026-08-23** —
   confirmed against five 2025 holiday dates, see step 1. This was the risk that could have
   silently poisoned the whole year, and nothing in the scrape output could have caught it.
4. Once real numbers exist — which cuts matter most (per-platoon? per-month? day-vs-night?
   per-code?).

---

## New machine setup

✅ Done on this machine 2026-08-23 (`C:\dev\betterstff`), through the `--validate` step.
Node here is **v22.19.0**, not the v24 assumed below — fine, `--env-file` needs ≥20.6.
Only the two long backfills remain.

```bash
git clone https://github.com/beezkneez/telstaff.git && cd telstaff
npm install
npx playwright install chromium
# create .env with:
#   TELESTAFF_USER, TELESTAFF_PASS
#   DATABASE_URL   (Railway PUBLIC url, not *.railway.internal)

# one-time schema step against Railway — the backfill refuses to run without it
node --env-file=.env scripts/apply-migration.mjs prisma/manual-migrations/001_add_ot_code.sql

# step 0 is already resolved — codes are OTWP + OTNP, which is the script default
node --env-file=.env scripts/backfill-ot.mjs --validate --from 2026-04-01 --to 2026-04-30 --limit 5
node --env-file=.env scripts/backfill-ot.mjs --from 2025-01-01 --to 2025-12-31
node --env-file=.env scripts/backfill-ot.mjs --from 2026-01-01 --to 2026-08-23
```

Runtime: 2025 ≈ 6.5h (730 units, both codes). 2026 ≈ 3.5–4h (468 units, OTNP only).
Both resumable — Ctrl+C costs nothing, re-running skips completed work.

Repo has no `tsx`/`ts-node` — scripts are plain `.mjs` run with bare `node`
(v24 present; `--env-file` needs ≥20.6). Playwright and `pg` are already dependencies.
