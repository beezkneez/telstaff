// Truck categories for the truck-history leaderboard. Shared by server and client, so
// keep this free of server-only imports.
//
// Colours are fixed per category (never by rank) and were checked for colour-blind
// separation against the dark surface (#0c1015) in this order.

export const TRUCK_CATEGORIES = [
  { key: "pump", label: "Pump", color: "#3987e5" },
  { key: "ladder", label: "Ladder", color: "#d95926" },
  { key: "hazmat", label: "Hazmat", color: "#199e70" },
  { key: "rescue", label: "Rescue", color: "#c98500" },
  { key: "tanker", label: "Tanker", color: "#d55181" },
  { key: "spare", label: "Spare FF", color: "#9085e9" },
  { key: "other", label: "Other", color: "#64748b" },
] as const;

export type TruckCategory = (typeof TRUCK_CATEGORIES)[number]["key"];

// Map the scraper's TruckAssignment.type onto a leaderboard category.
export function categoryForType(type: string): TruckCategory {
  switch (type) {
    case "Engine": return "pump";
    case "Ladder": return "ladder";
    case "Hazmat": return "hazmat";
    case "Rescue": return "rescue";
    case "Tanker": return "tanker";
    case "OffRoster": return "spare";
    default: return "other";
  }
}

export interface TruckHistoryPerson {
  name: string;
  rank: string;
  platoons: string[];
  shifts: number; // distinct (date, platoon) shifts at the station
  byCategory: Partial<Record<TruckCategory, number>>;
  byTruck: Record<string, number>;
  firstDate: string;
  lastDate: string;
}

export interface TruckHistoryJobStatus {
  running: boolean;
  total: number;
  done: number;
  failed: number;
  current: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  avgMs: number | null;
  cancelled: boolean;
  label: string | null;
}

export interface TruckHistoryResponse {
  from: string;
  to: string;
  platoons: string[];
  station: number | null;
  people: TruckHistoryPerson[];
  trucks: { truck: string; category: TruckCategory; count: number }[];
  coverage: { expected: number; cached: number; missing: number };
  job: TruckHistoryJobStatus;
}
