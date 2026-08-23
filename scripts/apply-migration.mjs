// Runs a .sql file against DATABASE_URL using the `pg` driver already in package.json,
// so the manual migration doesn't require psql to be installed. On Windows psql usually
// isn't on PATH unless Postgres was installed locally, and this project talks to a remote
// Railway database — so there's often no psql anywhere.
//
// Usage:
//   node --env-file=.env scripts/apply-migration.mjs prisma/manual-migrations/001_add_ot_code.sql
//
// The SQL files here are idempotent and wrapped in BEGIN/COMMIT, so re-running is safe.

import { readFile } from "node:fs/promises";
import pg from "pg";

const file = process.argv[2];
if (!file) {
  console.error("Usage: node --env-file=.env scripts/apply-migration.mjs <path-to.sql>");
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error("Missing DATABASE_URL in env.");
  process.exit(1);
}

const sql = await readFile(file, "utf8");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });

try {
  await client.connect();
  const { host, port, pathname } = new URL(process.env.DATABASE_URL);
  console.log(`Connected to ${host}:${port}${pathname}`);
  console.log(`Applying ${file}...`);

  await client.query(sql);
  console.log("Applied.\n");

  // Show the resulting state so the outcome is visible rather than assumed.
  const cols = await client.query(
    `SELECT column_name, data_type, column_default
       FROM information_schema.columns
      WHERE table_name = 'OTWPCache' ORDER BY ordinal_position`
  );
  console.log("OTWPCache columns:");
  for (const c of cols.rows) {
    console.log(`  ${c.column_name.padEnd(12)} ${c.data_type}${c.column_default ? ` default ${c.column_default}` : ""}`);
  }

  const idx = await client.query(
    `SELECT indexname FROM pg_indexes WHERE tablename = 'OTWPCache' ORDER BY indexname`
  );
  console.log("\nIndexes:");
  for (const i of idx.rows) console.log(`  ${i.indexname}`);

  const byCode = await client.query(
    `SELECT code, count(*)::int AS rows, min(date) AS first, max(date) AS last
       FROM "OTWPCache" GROUP BY code ORDER BY code`
  );
  console.log("\nExisting rows by code:");
  if (byCode.rowCount === 0) {
    console.log("  (table is empty)");
  } else {
    for (const r of byCode.rows) {
      const f = r.first?.toISOString?.().split("T")[0] ?? r.first;
      const l = r.last?.toISOString?.().split("T")[0] ?? r.last;
      console.log(`  ${String(r.code).padEnd(6)} ${String(r.rows).padStart(6)} rows   ${f} → ${l}`);
    }
    console.log("\n  Before the backfill this should be one line: OTWP.");
  }
} catch (err) {
  console.error("\nFAILED:", err.message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
