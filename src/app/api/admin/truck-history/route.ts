import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { decrypt } from "@/lib/encryption";
import {
  ALL_PLATOONS,
  aggregateTruckHistory,
  cancelJob,
  findMissingDays,
  getJobStatus,
  startScrapeJob,
  todayEdmonton,
} from "@/lib/truck-history";
import type { TruckHistoryResponse } from "@/lib/truck-categories";

export const dynamic = "force-dynamic";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 800;

async function requireAdmin() {
  const session = await getServerSession(authOptions);
  if (!session) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  const userId = (session.user as { id: string }).id;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { isAdmin: true, telestaff_username: true, telestaff_password: true },
  });
  if (!user?.isAdmin) return { error: NextResponse.json({ error: "Admin only" }, { status: 403 }) };
  return { user };
}

// Validates platoons / station / range. The end date is capped at today — future
// rosters are forecasts, not trucks people have actually been on.
function parseQuery(input: { platoons?: unknown; station?: unknown; from?: unknown; to?: unknown }) {
  const raw = Array.isArray(input.platoons)
    ? input.platoons.map(String)
    : String(input.platoons ?? "").split(",");
  const platoons = ALL_PLATOONS.filter((p) => raw.includes(p));
  if (platoons.length === 0) return { error: "Pick at least one platoon" };

  const stationRaw = String(input.station ?? "all");
  const station = stationRaw === "all" ? null : parseInt(stationRaw, 10);
  if (station !== null && (!Number.isFinite(station) || station < 1 || station > 99)) {
    return { error: "Invalid station" };
  }

  const from = String(input.from ?? "");
  let to = String(input.to ?? "");
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) return { error: "Dates must be YYYY-MM-DD" };
  const today = todayEdmonton();
  if (to > today) to = today;
  if (from > to) return { error: "Start date is after end date" };
  const days = (Date.parse(to) - Date.parse(from)) / 86400000;
  if (days > MAX_RANGE_DAYS) return { error: "Range too long (max ~2 years)" };

  return { query: { platoons, station, from, to } };
}

export async function GET(req: Request) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;

  const url = new URL(req.url);
  if (url.searchParams.get("action") === "status") {
    return NextResponse.json({ job: getJobStatus() });
  }

  const parsed = parseQuery({
    platoons: url.searchParams.get("platoons"),
    station: url.searchParams.get("station"),
    from: url.searchParams.get("from"),
    to: url.searchParams.get("to"),
  });
  if (parsed.error) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const q = parsed.query!;

  const [{ people, trucks }, { expected, missing }] = await Promise.all([
    aggregateTruckHistory(q),
    findMissingDays(q.platoons, q.from, q.to),
  ]);

  const body: TruckHistoryResponse = {
    ...q,
    people,
    trucks,
    coverage: {
      expected: expected.length,
      cached: expected.length - missing.length,
      missing: missing.length,
    },
    job: getJobStatus(),
  };
  return NextResponse.json(body);
}

export async function POST(req: Request) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  const body = await req.json().catch(() => ({}));

  if (body.action === "cancel") {
    cancelJob();
    return NextResponse.json({ job: getJobStatus() });
  }

  if (body.action !== "scrape") {
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  }

  const { user } = auth;
  if (!user.telestaff_username || !user.telestaff_password) {
    return NextResponse.json(
      { error: "Add your Telestaff login on your profile first" },
      { status: 400 }
    );
  }

  const parsed = parseQuery({ ...body, station: "all" });
  if (parsed.error) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const q = parsed.query!;

  // A roster scrape covers every station at once, so the station choice doesn't matter
  // here. "force" re-scrapes days that are already saved.
  const { expected, missing } = await findMissingDays(q.platoons, q.from, q.to);
  const days = body.force ? expected : missing;
  if (days.length === 0) {
    return NextResponse.json({ started: false, message: "Every shift in this range is already saved", job: getJobStatus() });
  }

  const started = startScrapeJob(
    { username: decrypt(user.telestaff_username), password: decrypt(user.telestaff_password) },
    days,
    `PLT ${q.platoons.join(", ")} · ${q.from} → ${q.to}`
  );
  if (!started) {
    return NextResponse.json({ error: "A scrape is already running", job: getJobStatus() }, { status: 409 });
  }

  return NextResponse.json({ started: true, total: days.length, job: getJobStatus() });
}
