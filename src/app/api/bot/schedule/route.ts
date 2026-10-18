// src/app/api/bot/schedule/route.ts
// Read-only lookup endpoint for Fire Bot. Protected by a bearer token (BOT_API_TOKEN).
//
//   GET /api/bot/schedule?name=casey&date=2026-10-18&days=4
//   GET /api/bot/schedule?truck=pump%208&date=2026-10-18
//   GET /api/bot/schedule?date=2026-10-18            (everything for that day)
//
// date defaults to today in Edmonton; days defaults to 1 (max 14).
import { NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { prisma } from "@/lib/prisma";
import type { StationStaffing } from "@/lib/types";

export const dynamic = "force-dynamic";

function authorized(req: Request): boolean {
  const expected = process.env.BOT_API_TOKEN;
  if (!expected) return false;
  const got = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function edmontonToday(): string {
  // en-CA formats as YYYY-MM-DD
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Edmonton" });
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

export async function GET(req: Request) {
  if (!authorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const name = searchParams.get("name")?.trim() || "";
  const truck = searchParams.get("truck")?.trim() || "";
  const start = searchParams.get("date") || edmontonToday();
  const days = Math.min(Math.max(parseInt(searchParams.get("days") || "1", 10) || 1, 1), 14);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) {
    return NextResponse.json({ error: "date must be YYYY-MM-DD" }, { status: 400 });
  }

  const from = new Date(start + "T00:00:00Z");
  const to = new Date(from.getTime() + (days - 1) * 86400000);

  const rows = await prisma.staffingCache.findMany({
    where: { date: { gte: from, lte: to } },
    orderBy: [{ date: "asc" }, { platoon: "asc" }, { station: "asc" }],
  });

  // Every word of the name must appear in the crew member's name ("dean casey" matches "CASEY, DEAN").
  const nameWords = name.toLowerCase().split(/[\s,]+/).filter(Boolean);
  const truckKey = norm(truck);

  const results: unknown[] = [];
  const coverage: Record<string, string[]> = {};

  for (const row of rows) {
    const date = row.date.toISOString().slice(0, 10);
    (coverage[date] ||= []).includes(row.platoon) || coverage[date].push(row.platoon);
    const data = row.data as unknown as StationStaffing;
    for (const t of data?.trucks || []) {
      if (truckKey && norm(t.truck) !== truckKey && !norm(t.truck).endsWith(truckKey)) continue;
      const crew = (t.crew || []).filter((m) => {
        if (!nameWords.length) return true;
        const n = (m.name || "").toLowerCase();
        return nameWords.every((w) => n.includes(w));
      });
      if (!crew.length && nameWords.length) continue;
      results.push({
        date,
        platoon: row.platoon,
        station: row.station,
        truck: t.truck,
        type: t.type,
        crew: crew.map((m) => ({
          name: m.name,
          rank: m.rank,
          position: m.positionCode || m.position,
          status: m.status,
        })),
        scrapedAt: row.scrapedAt,
      });
    }
  }

  return NextResponse.json({ query: { name, truck, start, days }, coverage, results });
}